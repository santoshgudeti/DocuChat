import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import { createPrismaClient } from '../src/db/prisma.js';
import { createServerLifecycle } from '../src/lifecycle.js';
import {
  MAX_DELETION_ATTEMPTS,
  listExhaustedDeletionTasks,
  processDocumentDeletionTasks,
  retryExhaustedDeletionTask,
} from '../src/services/deletion.service.js';
import { reconcileStorageAndDeletions } from '../src/services/reconciliation.service.js';
import {
  createLocalStorageBackend,
  ensureStorageDirectories,
  moveStagedFileToPermanent,
  resolveStoragePath,
  type FileMoveOps,
  type StorageBackend,
} from '../src/services/storage/local-storage.service.js';
import { sanitizeErrorForLog } from '../src/utils/errors.js';

const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ??
  'postgresql://docuchat:docuchat_dev_only@localhost:5432/docuchat_test?schema=public';

if (!/docuchat_test\b/.test(testDatabaseUrl)) {
  throw new Error(
    `Refusing to run destructive test cleanup against non-test database: ${testDatabaseUrl}`,
  );
}

const prisma = createPrismaClient(testDatabaseUrl);
let storageRoot = '';

function makeTestEnv(storageDir: string, overrides: Record<string, string> = {}) {
  return parseEnv({
    ...process.env,
    NODE_ENV: 'test',
    DATABASE_URL: testDatabaseUrl,
    TEST_DATABASE_URL: testDatabaseUrl,
    SESSION_TOKEN_SECRET: process.env.SESSION_TOKEN_SECRET || randomBytes(32).toString('hex'),
    SESSION_COOKIE_NAME: 'docuchat_session',
    SESSION_TTL_HOURS: '24',
    WEB_ORIGIN: 'http://localhost:3000',
    TRUST_PROXY: 'false',
    STORAGE_ROOT: storageDir,
    MAX_UPLOAD_BYTES: '1048576',
    INGEST_MAX_GLOBAL_QUEUED: '20',
    INGEST_MAX_USER_OUTSTANDING: '10',
    ...overrides,
  });
}

function makePdfBuffer(marker = 'Phase3A1'): Buffer {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n% ${marker}\n%%EOF\n`,
    'utf8',
  );
}

function extractSessionCookie(setCookieHeader: string[] | string | undefined): string {
  const headers = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  const match = headers.find((cookie) => cookie.startsWith('docuchat_session='));
  if (!match) {
    throw new Error('Expected session cookie to be set');
  }
  return match.split(';')[0]!;
}

async function registerAndGetCookie(app: ReturnType<typeof createApp>, email: string) {
  const res = await request(app)
    .post('/auth/register')
    .set('Origin', 'http://localhost:3000')
    .send({ email, password: 'StrongPassword123!' })
    .expect(201);
  return {
    cookie: extractSessionCookie(res.headers['set-cookie']),
    userId: res.body.user.id as string,
  };
}

async function listAllFilesRecursively(dir: string): Promise<string[]> {
  const results: string[] = [];
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listAllFilesRecursively(full)));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

async function resetTestDatabase() {
  await prisma.storageDeletionTask.deleteMany();
  await prisma.messageSource.deleteMany();
  await prisma.message.deleteMany();
  await prisma.conversation.deleteMany();
  await prisma.documentChunk.deleteMany();
  await prisma.documentVersion.deleteMany();
  await prisma.document.deleteMany();
  await prisma.session.deleteMany();
  await prisma.user.deleteMany();
}

describe('Phase 3A.1: Concurrency, EXDEV, Multer Cleanup, Lifecycle & Directory Hygiene', () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await resetTestDatabase();
    storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'docuchat-p3a1-'));
    await ensureStorageDirectories(storageRoot);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await resetTestDatabase();
    if (storageRoot) {
      await fs.rm(storageRoot, { recursive: true, force: true }).catch(() => undefined);
    }
    await prisma.$disconnect();
  });

  it('1. handles two simultaneous DELETE requests without P2025 or double-unlink errors', async () => {
    const realStorage = createLocalStorageBackend(storageRoot);
    let unlinkCalls = 0;
    const delayedStorage: StorageBackend = {
      async unlinkStorageKey(storageKey) {
        unlinkCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 60));
        return realStorage.unlinkStorageKey(storageKey);
      },
      removeEmptyDocumentDir: realStorage.removeEmptyDocumentDir,
    };

    const app = createApp({
      prisma,
      env: makeTestEnv(storageRoot),
      rateLimit: { enabled: false },
      storage: delayedStorage,
    });
    const { cookie } = await registerAndGetCookie(app, 'simul-del@example.com');

    const up = await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('simul-del'), {
        filename: 'simul.pdf',
        contentType: 'application/pdf',
      })
      .expect(201);
    const docId = up.body.document.id as string;

    const [del1, del2] = await Promise.all([
      request(app).delete(`/documents/${docId}`).set('Cookie', cookie).set('Origin', 'http://localhost:3000'),
      request(app).delete(`/documents/${docId}`).set('Cookie', cookie).set('Origin', 'http://localhost:3000'),
    ]);

    expect([del1.status, del2.status]).toEqual([200, 200]);
    expect(unlinkCalls).toBe(1); // claimed once via FOR UPDATE SKIP LOCKED
    expect(await prisma.document.count({ where: { id: docId } })).toBe(0);
    expect(await prisma.storageDeletionTask.count({ where: { documentId: docId } })).toBe(0);
    expect(await listAllFilesRecursively(storageRoot)).toEqual([]);
  });

  it('2. handles DELETE racing with reconcileStorageAndDeletions safely', async () => {
    const realStorage = createLocalStorageBackend(storageRoot);
    let unlinkCalls = 0;
    const gatedStorage: StorageBackend = {
      async unlinkStorageKey(storageKey) {
        unlinkCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 60));
        return realStorage.unlinkStorageKey(storageKey);
      },
      removeEmptyDocumentDir: realStorage.removeEmptyDocumentDir,
    };

    const app = createApp({
      prisma,
      env: makeTestEnv(storageRoot),
      rateLimit: { enabled: false },
      storage: gatedStorage,
    });
    const { cookie, userId } = await registerAndGetCookie(app, 'race-rec@example.com');

    const up = await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('race-rec'), {
        filename: 'race.pdf',
        contentType: 'application/pdf',
      })
      .expect(201);
    const docId = up.body.document.id as string;
    const ver = await prisma.documentVersion.findFirstOrThrow({ where: { documentId: docId } });

    // Pre-tombstone with due task so reconciler & DELETE race on the exact same task
    await prisma.document.update({
      where: { id: docId },
      data: { status: 'DELETED', deletedAt: new Date(), activeVersionId: null },
    });
    await prisma.storageDeletionTask.create({
      data: {
        documentId: docId,
        userId,
        storageKey: ver.storageKey,
        nextRetryAt: new Date(Date.now() - 1000),
      },
    });

    const [delRes, recReport] = await Promise.all([
      request(app).delete(`/documents/${docId}`).set('Cookie', cookie).set('Origin', 'http://localhost:3000'),
      reconcileStorageAndDeletions(prisma, storageRoot, gatedStorage),
    ]);

    expect(delRes.status).toBe(200);
    expect(unlinkCalls).toBe(1);
    expect(recReport.retriedDocuments).toBeLessThanOrEqual(1);
    expect(await prisma.document.count({ where: { id: docId } })).toBe(0);
    expect(await prisma.storageDeletionTask.count({ where: { documentId: docId } })).toBe(0);
    expect(await listAllFilesRecursively(storageRoot)).toEqual([]);
  });

  it('3, 4 & 5. runs concurrent reconciliations without double-claiming, retries due tasks, and finalizes tombstoned docs', async () => {
    const realStorage = createLocalStorageBackend(storageRoot);
    let unlinkCalls = 0;
    const slowStorage: StorageBackend = {
      async unlinkStorageKey(storageKey) {
        unlinkCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 60));
        return realStorage.unlinkStorageKey(storageKey);
      },
      removeEmptyDocumentDir: realStorage.removeEmptyDocumentDir,
    };

    const app = createApp({
      prisma,
      env: makeTestEnv(storageRoot),
      rateLimit: { enabled: false },
      storage: slowStorage,
    });
    const { cookie, userId } = await registerAndGetCookie(app, 'conc-rec@example.com');

    // Doc 1: due StorageDeletionTask -> retried by concurrent reconciliations
    const up1 = await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('due-task'), { filename: 'due.pdf', contentType: 'application/pdf' })
      .expect(201);
    const doc1Id = up1.body.document.id as string;
    const ver1 = await prisma.documentVersion.findFirstOrThrow({ where: { documentId: doc1Id } });
    await prisma.document.update({
      where: { id: doc1Id },
      data: { status: 'DELETED', deletedAt: new Date(), activeVersionId: null },
    });
    await prisma.storageDeletionTask.create({
      data: {
        documentId: doc1Id,
        userId,
        storageKey: ver1.storageKey,
        nextRetryAt: new Date(Date.now() - 5000),
      },
    });

    // Doc 2: tombstoned doc whose task already completed prior to crash -> finalized by reconciler
    const up2 = await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('completed-crash'), {
        filename: 'done.pdf',
        contentType: 'application/pdf',
      })
      .expect(201);
    const doc2Id = up2.body.document.id as string;
    const ver2 = await prisma.documentVersion.findFirstOrThrow({ where: { documentId: doc2Id } });
    await realStorage.unlinkStorageKey(ver2.storageKey);
    await prisma.document.update({
      where: { id: doc2Id },
      data: { status: 'DELETED', deletedAt: new Date(), activeVersionId: null },
    });
    await prisma.storageDeletionTask.create({
      data: {
        documentId: doc2Id,
        userId,
        storageKey: ver2.storageKey,
        completedAt: new Date(),
      },
    });

    const [rep1, rep2] = await Promise.all([
      reconcileStorageAndDeletions(prisma, storageRoot, slowStorage),
      reconcileStorageAndDeletions(prisma, storageRoot, slowStorage),
    ]);

    expect(unlinkCalls).toBe(1);
    expect(rep1.finalizedDocuments + rep2.finalizedDocuments).toBe(2);
    expect(await prisma.document.count({ where: { id: { in: [doc1Id, doc2Id] } } })).toBe(0);
    expect(await prisma.storageDeletionTask.count()).toBe(0);
    expect(await listAllFilesRecursively(storageRoot)).toEqual([]);
  });

  it('6, 7 & 8. exercises EXDEV .part copy/fsync/rename fallback and cleans .part on copy or rename failure', async () => {
    const userId = randomUUID();
    const docId = randomUUID();
    const pdf = makePdfBuffer('exdev-content');

    // 6. Successful EXDEV copy -> fsync -> rename -> unlink staged
    const stagedOk = path.join(storageRoot, '_tmp', `${randomUUID()}.tmp`);
    await fs.writeFile(stagedOk, pdf);
    const keyOk = `${userId}/${docId}/${randomUUID()}.pdf`;

    const exdevOnceOps: FileMoveOps = {
      async rename(oldPath, newPath) {
        if (oldPath === stagedOk) {
          const err = new Error('EXDEV') as NodeJS.ErrnoException;
          err.code = 'EXDEV';
          throw err;
        }
        await fs.rename(oldPath, newPath);
      },
      async copyToPartAndSync(s, p) {
        await fs.copyFile(s, p);
      },
      chmod: (p, m) => fs.chmod(p, m),
    };

    const destOk = await moveStagedFileToPermanent(stagedOk, storageRoot, keyOk, exdevOnceOps);
    expect((await fs.readFile(destOk)).equals(pdf)).toBe(true);
    await expect(fs.access(stagedOk)).rejects.toThrow();
    await expect(fs.access(`${destOk}.part`)).rejects.toThrow();

    // 7. Partial copy failure cleans .part and leaves no target file
    const stagedCopyFail = path.join(storageRoot, '_tmp', `${randomUUID()}.tmp`);
    await fs.writeFile(stagedCopyFail, pdf);
    const keyCopyFail = `${userId}/${docId}/${randomUUID()}.pdf`;
    const copyFailOps: FileMoveOps = {
      async rename() {
        const err = new Error('EXDEV') as NodeJS.ErrnoException;
        err.code = 'EXDEV';
        throw err;
      },
      async copyToPartAndSync(_s, p) {
        await fs.writeFile(p, 'partial');
        throw new Error('ENOSPC during copy');
      },
      chmod: (p, m) => fs.chmod(p, m),
    };

    await expect(
      moveStagedFileToPermanent(stagedCopyFail, storageRoot, keyCopyFail, copyFailOps),
    ).rejects.toThrow(/ENOSPC/);
    const expectedCopyFailTarget = resolveStoragePath(storageRoot, keyCopyFail);
    await expect(fs.access(expectedCopyFailTarget)).rejects.toThrow();
    await expect(fs.access(`${expectedCopyFailTarget}.part`)).rejects.toThrow();

    // 8. Rename failure after copy cleans .part and leaves no target file
    const stagedRenameFail = path.join(storageRoot, '_tmp', `${randomUUID()}.tmp`);
    await fs.writeFile(stagedRenameFail, pdf);
    const keyRenameFail = `${userId}/${docId}/${randomUUID()}.pdf`;
    const renameFailOps: FileMoveOps = {
      async rename(oldPath) {
        if (oldPath === stagedRenameFail) {
          const err = new Error('EXDEV') as NodeJS.ErrnoException;
          err.code = 'EXDEV';
          throw err;
        }
        throw new Error('EIO on .part rename');
      },
      async copyToPartAndSync(s, p) {
        await fs.copyFile(s, p);
      },
      chmod: (p, m) => fs.chmod(p, m),
    };

    await expect(
      moveStagedFileToPermanent(stagedRenameFail, storageRoot, keyRenameFail, renameFailOps),
    ).rejects.toThrow(/EIO/);
    const expectedRenameFailTarget = resolveStoragePath(storageRoot, keyRenameFail);
    await expect(fs.access(expectedRenameFailTarget)).rejects.toThrow();
    await expect(fs.access(`${expectedRenameFailTarget}.part`)).rejects.toThrow();
  });

  it('9. recovers crash-like state after physical unlink before task completion (ENOENT idempotent)', async () => {
    const app = createApp({ prisma, env: makeTestEnv(storageRoot), rateLimit: { enabled: false } });
    const { cookie, userId } = await registerAndGetCookie(app, 'crash-unlink@example.com');

    const up = await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('crash-after-unlink'), {
        filename: 'crash.pdf',
        contentType: 'application/pdf',
      })
      .expect(201);

    const docId = up.body.document.id as string;
    const ver = await prisma.documentVersion.findFirstOrThrow({ where: { documentId: docId } });

    // Simulate crash right after physical unlink before completedAt was written
    await fs.unlink(resolveStoragePath(storageRoot, ver.storageKey));
    await prisma.document.update({
      where: { id: docId },
      data: { status: 'DELETED', deletedAt: new Date(), activeVersionId: null },
    });
    await prisma.storageDeletionTask.create({
      data: {
        documentId: docId,
        userId,
        storageKey: ver.storageKey,
        nextRetryAt: new Date(Date.now() - 1000),
      },
    });

    const report = await reconcileStorageAndDeletions(
      prisma,
      storageRoot,
      createLocalStorageBackend(storageRoot),
    );

    expect(report.retriedDocuments).toBe(1);
    expect(report.finalizedDocuments).toBe(1);
    expect(await prisma.document.count({ where: { id: docId } })).toBe(0);
    expect(await prisma.storageDeletionTask.count({ where: { documentId: docId } })).toBe(0);
  });

  it('10. returns 404 without path leakage when physical PDF is missing during download', async () => {
    const app = createApp({ prisma, env: makeTestEnv(storageRoot), rateLimit: { enabled: false } });
    const { cookie } = await registerAndGetCookie(app, 'missing-dl@example.com');

    const up = await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('missing-dl'), {
        filename: 'gone.pdf',
        contentType: 'application/pdf',
      })
      .expect(201);

    const docId = up.body.document.id as string;
    const versionId = up.body.version.id as string;
    const ver = await prisma.documentVersion.findUniqueOrThrow({ where: { id: versionId } });
    await fs.unlink(resolveStoragePath(storageRoot, ver.storageKey));

    const dlRes = await request(app)
      .get(`/documents/${docId}/versions/${versionId}/file`)
      .set('Cookie', cookie);

    expect(dlRes.status).toBe(404);
    expect(dlRes.body.error.code).toBe('NOT_FOUND');
    expect(JSON.stringify(dlRes.body)).not.toContain(storageRoot);
  });

  it('11. enforces upload rate-limit and cleans temporary files when rate limited', async () => {
    const app = createApp({
      prisma,
      env: makeTestEnv(storageRoot),
      rateLimit: { enabled: true, windowMs: 60_000, uploadMax: 2, loginMax: 20, registerMax: 10 },
    });
    const { cookie } = await registerAndGetCookie(app, 'upload-rl@example.com');

    await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('rl-1'), { filename: '1.pdf', contentType: 'application/pdf' })
      .expect(201);

    await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('rl-2'), { filename: '2.pdf', contentType: 'application/pdf' })
      .expect(201);

    const limited = await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('rl-3'), { filename: '3.pdf', contentType: 'application/pdf' });

    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(await listAllFilesRecursively(path.join(storageRoot, '_tmp'))).toEqual([]);
  });

  it('12. rejects multiple file parts and immediately cleans every staged temp file', async () => {
    const app = createApp({ prisma, env: makeTestEnv(storageRoot), rateLimit: { enabled: false } });
    const { cookie } = await registerAndGetCookie(app, 'multifile@example.com');

    const res = await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('first'), { filename: 'first.pdf', contentType: 'application/pdf' })
      .attach('file', makePdfBuffer('second'), { filename: 'second.pdf', contentType: 'application/pdf' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_UPLOAD');
    expect(await prisma.document.count()).toBe(0);
    expect(await listAllFilesRecursively(storageRoot)).toEqual([]);
  });

  it('13. lifecycle skips overlapping reconciliation, survives errors, and shutdown waits before DB disconnect', async () => {
    let resolveReconcile!: () => void;
    let runs = 0;
    let disconnected = false;
    let serverClosed = false;
    const loggedErrors: string[] = [];

    const mockServer = {
      close(cb?: () => void) {
        serverClosed = true;
        cb?.();
        return this as never;
      },
    };

    const lifecycle = createServerLifecycle({
      server: mockServer,
      reconcileIntervalMs: 60_000,
      onError: (msg) => loggedErrors.push(msg),
      async runReconciliation() {
        runs += 1;
        if (runs === 1) {
          throw new Error('EACCES at C:\\secret\\storage\\file.pdf');
        }
        await new Promise<void>((resolve) => {
          resolveReconcile = resolve;
        });
      },
      async disconnectDb() {
        disconnected = true;
      },
    });

    // First run errors safely without disabling future runs or leaking paths
    await lifecycle.triggerReconciliation();
    expect(runs).toBe(1);
    expect(loggedErrors[0]).toContain('Storage reconciliation error:');
    expect(loggedErrors[0]).not.toContain('C:\\secret');

    // Second run stays in flight; overlapping trigger is skipped
    const activeRun = lifecycle.triggerReconciliation();
    expect(lifecycle.isReconciling()).toBe(true);
    const overlapped = await lifecycle.triggerReconciliation();
    expect(overlapped).toBe(false);
    expect(runs).toBe(2);

    // Trigger shutdown twice simultaneously: server closes, waits for active reconciliation before disconnect
    const s1 = lifecycle.shutdown('SIGTERM');
    const s2 = lifecycle.shutdown('SIGINT');
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(serverClosed).toBe(true);
    expect(disconnected).toBe(false);

    resolveReconcile();
    await Promise.all([activeRun, s1, s2]);
    expect(disconnected).toBe(true);
  });

  it('14. cleans empty document directories on failure/reconciliation while preserving non-empty valid directories', async () => {
    const app = createApp({
      prisma,
      env: makeTestEnv(storageRoot, { INGEST_MAX_USER_OUTSTANDING: '1' }),
      rateLimit: { enabled: false },
    });
    const { cookie, userId } = await registerAndGetCookie(app, 'emptydir@example.com');

    // First upload succeeds -> creates <userId>/<doc1>/...
    const ok = await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('valid-keep'), {
        filename: 'keep.pdf',
        contentType: 'application/pdf',
      })
      .expect(201);
    const doc1Id = ok.body.document.id as string;

    // Second upload rejected with 429 -> must NOT leave an empty doc2 folder under <userId>/
    await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('rejected-2'), {
        filename: 'rej.pdf',
        contentType: 'application/pdf',
      })
      .expect(429);

    const userEntriesAfter429 = await fs.readdir(path.join(storageRoot, userId));
    expect(userEntriesAfter429).toEqual([doc1Id]);

    // Aged orphan inside separate doc dir -> reconciliation removes file AND empty dir, keeping doc1 untouched
    const orphanDocId = randomUUID();
    const orphanDir = path.join(storageRoot, userId, orphanDocId);
    await fs.mkdir(orphanDir, { recursive: true });
    const orphanFile = path.join(orphanDir, 'orphan.pdf');
    await fs.writeFile(orphanFile, makePdfBuffer('orphan'));
    const oldTime = new Date(Date.now() - 30 * 60 * 1000);
    await fs.utimes(orphanFile, oldTime, oldTime);

    await reconcileStorageAndDeletions(
      prisma,
      storageRoot,
      createLocalStorageBackend(storageRoot),
    );

    await expect(fs.access(orphanDir)).rejects.toThrow();
    const userEntriesAfterReconcile = await fs.readdir(path.join(storageRoot, userId));
    expect(userEntriesAfterReconcile).toEqual([doc1Id]);

    // Verify error path redaction helper directly
    const winErr = new Error('ENOENT: open C:\\Users\\santo\\storage\\u\\d.pdf failed');
    const posixErr = new Error('EACCES: unlink /var/lib/docuchat/storage/u/d.pdf');
    expect(sanitizeErrorForLog(winErr)).not.toContain('C:\\Users');
    expect(sanitizeErrorForLog(posixErr)).not.toContain('/var/lib/docuchat');
  });

  it('A & B. reconciliation skips exhausted task (attempts = 10) while explicit DELETE recovers and purges it', async () => {
    const realStorage = createLocalStorageBackend(storageRoot);
    let unlinkCalls = 0;
    let shouldFail = true;
    const controlledStorage: StorageBackend = {
      async unlinkStorageKey(storageKey) {
        unlinkCalls += 1;
        if (shouldFail) {
          throw new Error('EACCES: permission denied');
        }
        return realStorage.unlinkStorageKey(storageKey);
      },
      removeEmptyDocumentDir: realStorage.removeEmptyDocumentDir,
    };

    const app = createApp({
      prisma,
      env: makeTestEnv(storageRoot),
      rateLimit: { enabled: false },
      storage: controlledStorage,
    });
    const { cookie, userId } = await registerAndGetCookie(app, 'exhaust-del@example.com');

    const up = await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('exhaust-test'), {
        filename: 'exhaust.pdf',
        contentType: 'application/pdf',
      })
      .expect(201);
    const docId = up.body.document.id as string;
    const ver = await prisma.documentVersion.findFirstOrThrow({ where: { documentId: docId } });
    const filePath = resolveStoragePath(storageRoot, ver.storageKey);

    await prisma.document.update({
      where: { id: docId },
      data: { status: 'DELETED', deletedAt: new Date(), activeVersionId: null },
    });
    await prisma.storageDeletionTask.create({
      data: {
        documentId: docId,
        userId,
        storageKey: ver.storageKey,
        attempts: MAX_DELETION_ATTEMPTS,
        lastError: 'EACCES: permission denied',
        nextRetryAt: new Date(Date.now() - 10_000),
      },
    });

    // A. Background reconciliation does NOT retry exhausted task
    const recReport = await reconcileStorageAndDeletions(prisma, storageRoot, controlledStorage);
    expect(recReport.retriedDocuments).toBe(0);
    expect(recReport.finalizedDocuments).toBe(0);
    expect(unlinkCalls).toBe(0);

    const taskAfterRec = await prisma.storageDeletionTask.findUniqueOrThrow({
      where: { storageKey: ver.storageKey },
    });
    expect(taskAfterRec.attempts).toBe(MAX_DELETION_ATTEMPTS);
    await expect(fs.access(filePath)).resolves.toBeUndefined();

    // B. Resolve underlying failure -> explicit DELETE recovers & purges
    shouldFail = false;
    const delRes = await request(app)
      .delete(`/documents/${docId}`)
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000');

    expect(delRes.status).toBe(200);
    expect(delRes.body).toEqual({ deleted: true, id: docId });
    expect(unlinkCalls).toBe(1);
    expect(await prisma.document.count({ where: { id: docId } })).toBe(0);
    expect(await prisma.storageDeletionTask.count({ where: { documentId: docId } })).toBe(0);
    await expect(fs.access(filePath)).rejects.toThrow();
  });

  it('C. internal recovery helper lists exhausted tasks without storage paths and retries them safely', async () => {
    const realStorage = createLocalStorageBackend(storageRoot);
    let shouldFail = true;
    const controlledStorage: StorageBackend = {
      async unlinkStorageKey(storageKey) {
        if (shouldFail) {
          throw new Error('EBUSY: locked');
        }
        return realStorage.unlinkStorageKey(storageKey);
      },
      removeEmptyDocumentDir: realStorage.removeEmptyDocumentDir,
    };

    const app = createApp({
      prisma,
      env: makeTestEnv(storageRoot),
      rateLimit: { enabled: false },
      storage: controlledStorage,
    });
    const owner = await registerAndGetCookie(app, 'helper-owner@example.com');
    const other = await registerAndGetCookie(app, 'helper-other@example.com');

    const up = await request(app)
      .post('/documents')
      .set('Cookie', owner.cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('helper-test'), {
        filename: 'helper.pdf',
        contentType: 'application/pdf',
      })
      .expect(201);
    const docId = up.body.document.id as string;
    const ver = await prisma.documentVersion.findFirstOrThrow({ where: { documentId: docId } });

    await prisma.document.update({
      where: { id: docId },
      data: { status: 'DELETED', deletedAt: new Date(), activeVersionId: null },
    });
    await prisma.storageDeletionTask.create({
      data: {
        documentId: docId,
        userId: owner.userId,
        storageKey: ver.storageKey,
        attempts: MAX_DELETION_ATTEMPTS,
        lastError: 'EBUSY: locked',
      },
    });

    const exhausted = await listExhaustedDeletionTasks(prisma, { userId: owner.userId });
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0]).toMatchObject({
      documentId: docId,
      userId: owner.userId,
      attempts: MAX_DELETION_ATTEMPTS,
      lastError: 'EBUSY: locked',
    });
    expect('storageKey' in exhausted[0]!).toBe(false);

    // Other user cannot invoke recovery helper on owner's task
    await expect(
      retryExhaustedDeletionTask(prisma, controlledStorage, docId, other.userId),
    ).rejects.toMatchObject({ statusCode: 404 });

    shouldFail = false;
    const outcome = await retryExhaustedDeletionTask(
      prisma,
      controlledStorage,
      docId,
      owner.userId,
    );
    expect(outcome).toEqual({ remaining: 0, activeClaimCount: 0, purged: true });
    expect(await listExhaustedDeletionTasks(prisma, { userId: owner.userId })).toEqual([]);
    expect(await prisma.document.count({ where: { id: docId } })).toBe(0);
  });

  it('D. reclaims an incomplete deletion task with an expired claim lease', async () => {
    const app = createApp({ prisma, env: makeTestEnv(storageRoot), rateLimit: { enabled: false } });
    const { cookie, userId } = await registerAndGetCookie(app, 'expired-claim@example.com');

    const up = await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('expired-lease'), {
        filename: 'expired.pdf',
        contentType: 'application/pdf',
      })
      .expect(201);
    const docId = up.body.document.id as string;
    const ver = await prisma.documentVersion.findFirstOrThrow({ where: { documentId: docId } });

    await prisma.document.update({
      where: { id: docId },
      data: { status: 'DELETED', deletedAt: new Date(), activeVersionId: null },
    });
    await prisma.storageDeletionTask.create({
      data: {
        documentId: docId,
        userId,
        storageKey: ver.storageKey,
        claimOwner: 'crashed-worker-uuid',
        claimExpiresAt: new Date(Date.now() - 10_000),
        nextRetryAt: new Date(Date.now() - 10_000),
      },
    });

    const report = await reconcileStorageAndDeletions(
      prisma,
      storageRoot,
      createLocalStorageBackend(storageRoot),
    );
    expect(report.retriedDocuments).toBe(1);
    expect(report.finalizedDocuments).toBe(1);
    expect(await prisma.document.count({ where: { id: docId } })).toBe(0);
    expect(await listAllFilesRecursively(storageRoot)).toEqual([]);
  });

  it('E. stale worker using old claimOwner cannot overwrite or complete a newly claimed task', async () => {
    const realStorage = createLocalStorageBackend(storageRoot);
    const app = createApp({ prisma, env: makeTestEnv(storageRoot), rateLimit: { enabled: false } });
    const { cookie, userId } = await registerAndGetCookie(app, 'stale-fence@example.com');

    const up = await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('stale-fence'), {
        filename: 'fence.pdf',
        contentType: 'application/pdf',
      })
      .expect(201);
    const docId = up.body.document.id as string;
    const ver = await prisma.documentVersion.findFirstOrThrow({ where: { documentId: docId } });

    await prisma.document.update({
      where: { id: docId },
      data: { status: 'DELETED', deletedAt: new Date(), activeVersionId: null },
    });
    await prisma.storageDeletionTask.create({
      data: {
        documentId: docId,
        userId,
        storageKey: ver.storageKey,
        nextRetryAt: new Date(Date.now() - 5000),
      },
    });

    let signalW1Entered!: () => void;
    const w1Entered = new Promise<void>((r) => {
      signalW1Entered = r;
    });
    let releaseW1!: () => void;
    const w1Gate = new Promise<void>((r) => {
      releaseW1 = r;
    });

    const w1Storage: StorageBackend = {
      async unlinkStorageKey() {
        signalW1Entered();
        await w1Gate;
        // Return success even though W1's lease expired while paused
        return { removed: true, wasMissing: false };
      },
      removeEmptyDocumentDir: realStorage.removeEmptyDocumentDir,
    };

    let signalW2Entered!: () => void;
    const w2Entered = new Promise<void>((r) => {
      signalW2Entered = r;
    });
    let releaseW2!: () => void;
    const w2Gate = new Promise<void>((r) => {
      releaseW2 = r;
    });

    const w2Storage: StorageBackend = {
      async unlinkStorageKey(storageKey) {
        signalW2Entered();
        await w2Gate;
        return realStorage.unlinkStorageKey(storageKey);
      },
      removeEmptyDocumentDir: realStorage.removeEmptyDocumentDir,
    };

    const w1Promise = processDocumentDeletionTasks(prisma, w1Storage, docId, userId, {
      forceDirect: true,
    });
    await w1Entered;

    const claimedByW1 = await prisma.storageDeletionTask.findUniqueOrThrow({
      where: { storageKey: ver.storageKey },
    });
    expect(claimedByW1.claimOwner).not.toBeNull();

    // Expire W1's claim in PostgreSQL and let W2 reclaim with a new claimOwner
    await prisma.$executeRaw`
      UPDATE storage_deletion_tasks
      SET claim_expires_at = NOW() - interval '5 seconds'
      WHERE id = ${claimedByW1.id}::uuid
    `;

    const w2Promise = processDocumentDeletionTasks(prisma, w2Storage, docId, userId, {
      forceDirect: true,
    });
    await w2Entered;

    const claimedByW2 = await prisma.storageDeletionTask.findUniqueOrThrow({
      where: { storageKey: ver.storageKey },
    });
    expect(claimedByW2.claimOwner).not.toBeNull();
    expect(claimedByW2.claimOwner).not.toBe(claimedByW1.claimOwner);

    // Release stale W1 while W2 holds the active claim -> W1 must NOT mark completedAt or purge
    releaseW1();
    const w1Outcome = await w1Promise;
    expect(w1Outcome.purged).toBe(false);

    const taskWhileW2Active = await prisma.storageDeletionTask.findUniqueOrThrow({
      where: { storageKey: ver.storageKey },
    });
    expect(taskWhileW2Active.completedAt).toBeNull();
    expect(taskWhileW2Active.claimOwner).toBe(claimedByW2.claimOwner);

    // Release W2 -> completes and purges cleanly
    releaseW2();
    const w2Outcome = await w2Promise;
    expect(w2Outcome).toEqual({ remaining: 0, activeClaimCount: 0, purged: true });
    expect(await prisma.document.count({ where: { id: docId } })).toBe(0);
  });

  it('F. forceDirect cannot steal an active unexpired claim belonging to another worker', async () => {
    const realStorage = createLocalStorageBackend(storageRoot);
    const app = createApp({ prisma, env: makeTestEnv(storageRoot), rateLimit: { enabled: false } });
    const { cookie, userId } = await registerAndGetCookie(app, 'no-steal@example.com');

    const up = await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('no-steal'), {
        filename: 'nosteal.pdf',
        contentType: 'application/pdf',
      })
      .expect(201);
    const docId = up.body.document.id as string;
    const ver = await prisma.documentVersion.findFirstOrThrow({ where: { documentId: docId } });

    await prisma.document.update({
      where: { id: docId },
      data: { status: 'DELETED', deletedAt: new Date(), activeVersionId: null },
    });
    await prisma.storageDeletionTask.create({
      data: {
        documentId: docId,
        userId,
        storageKey: ver.storageKey,
        nextRetryAt: new Date(Date.now() - 60_000),
      },
    });

    let signalActiveEntered!: () => void;
    const activeEntered = new Promise<void>((r) => {
      signalActiveEntered = r;
    });
    let releaseActive!: () => void;
    const activeGate = new Promise<void>((r) => {
      releaseActive = r;
    });

    let unlinkCount = 0;
    const trackedStorage: StorageBackend = {
      async unlinkStorageKey(storageKey) {
        unlinkCount += 1;
        if (unlinkCount === 1) {
          signalActiveEntered();
          await activeGate;
        }
        return realStorage.unlinkStorageKey(storageKey);
      },
      removeEmptyDocumentDir: realStorage.removeEmptyDocumentDir,
    };

    const firstWorker = processDocumentDeletionTasks(prisma, trackedStorage, docId, userId, {
      forceDirect: false,
    });
    await activeEntered;

    // Second worker calls forceDirect=true while first worker's 30s claim is still active
    const stealAttempt = await processDocumentDeletionTasks(
      prisma,
      trackedStorage,
      docId,
      userId,
      { forceDirect: true },
    );
    expect(unlinkCount).toBe(1);
    expect(stealAttempt).toEqual({ remaining: 1, activeClaimCount: 1, purged: false });

    releaseActive();
    const firstOutcome = await firstWorker;
    expect(firstOutcome).toEqual({ remaining: 0, activeClaimCount: 0, purged: true });
  });

  it('G. emits terminal-exhaustion structured log once on 9 -> 10 transition without paths or duplicates', async () => {
    const realStorage = createLocalStorageBackend(storageRoot);
    const failingStorage: StorageBackend = {
      async unlinkStorageKey() {
        throw new Error(`EACCES: cannot unlink ${path.join(storageRoot, 'secret-file.pdf')}`);
      },
      removeEmptyDocumentDir: realStorage.removeEmptyDocumentDir,
    };

    const app = createApp({
      prisma,
      env: makeTestEnv(storageRoot),
      rateLimit: { enabled: false },
      storage: failingStorage,
    });
    const { cookie, userId } = await registerAndGetCookie(app, 'exhaust-log@example.com');

    const up = await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('exhaust-log'), {
        filename: 'log.pdf',
        contentType: 'application/pdf',
      })
      .expect(201);
    const docId = up.body.document.id as string;
    const ver = await prisma.documentVersion.findFirstOrThrow({ where: { documentId: docId } });

    await prisma.document.update({
      where: { id: docId },
      data: { status: 'DELETED', deletedAt: new Date(), activeVersionId: null },
    });
    const task = await prisma.storageDeletionTask.create({
      data: {
        documentId: docId,
        userId,
        storageKey: ver.storageKey,
        attempts: 8,
        nextRetryAt: new Date(Date.now() - 5000),
      },
    });

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const getExhaustedLogs = () =>
      errSpy.mock.calls
        .map((args) => String(args[0]))
        .filter((msg) => msg.includes('storage_deletion_task_exhausted'));

    // Transition 8 -> 9: no terminal exhaustion log yet
    await processDocumentDeletionTasks(prisma, failingStorage, docId, userId, { forceDirect: true });
    expect(getExhaustedLogs()).toHaveLength(0);

    // Transition 9 -> 10: emits exactly 1 structured log without storage paths
    await processDocumentDeletionTasks(prisma, failingStorage, docId, userId, { forceDirect: true });
    const logsAt10 = getExhaustedLogs();
    expect(logsAt10).toHaveLength(1);
    const parsed = JSON.parse(logsAt10[0]!) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      event: 'storage_deletion_task_exhausted',
      taskId: task.id,
      documentId: docId,
      attempts: 10,
    });
    expect(String(parsed.error)).not.toContain(storageRoot);
    expect(String(parsed.error)).not.toContain(ver.storageKey);

    // Subsequent reconciliation passes emit NO duplicate exhaustion alerts
    await prisma.storageDeletionTask.update({
      where: { id: task.id },
      data: { nextRetryAt: new Date(Date.now() - 5000) },
    });
    await reconcileStorageAndDeletions(prisma, storageRoot, failingStorage);
    await reconcileStorageAndDeletions(prisma, storageRoot, failingStorage);
    expect(getExhaustedLogs()).toHaveLength(1);

    // Subsequent direct retry failure (10 -> 11) also emits NO duplicate exhaustion alert
    await processDocumentDeletionTasks(prisma, failingStorage, docId, userId, { forceDirect: true });
    expect(getExhaustedLogs()).toHaveLength(1);
  });

  it('H. M3 clock alignment: deletion retry backoff and reconciliation due checks use PostgreSQL NOW() despite +/-2h Node clock skew', async () => {
    const realStorage = createLocalStorageBackend(storageRoot);
    let shouldFail = true;
    const controlledStorage: StorageBackend = {
      async unlinkStorageKey(storageKey) {
        if (shouldFail) {
          throw Object.assign(new Error('EBUSY: simulated lock'), { code: 'EBUSY' });
        }
        return realStorage.unlinkStorageKey(storageKey);
      },
      removeEmptyDocumentDir: realStorage.removeEmptyDocumentDir,
    };

    const app = createApp({ prisma, env: makeTestEnv(storageRoot), rateLimit: { enabled: false } });
    const { cookie, userId } = await registerAndGetCookie(app, 'clock-align@example.com');

    const up = await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('clock-align'), {
        filename: 'clock.pdf',
        contentType: 'application/pdf',
      })
      .expect(201);
    const docId = up.body.document.id as string;
    const ver = await prisma.documentVersion.findFirstOrThrow({ where: { documentId: docId } });

    await prisma.document.update({
      where: { id: docId },
      data: { status: 'DELETED', deletedAt: new Date(), activeVersionId: null },
    });
    await prisma.$executeRaw`
      INSERT INTO storage_deletion_tasks (id, document_id, user_id, storage_key, attempts, next_retry_at, created_at)
      VALUES (${randomUUID()}::uuid, ${docId}::uuid, ${userId}::uuid, ${ver.storageKey}, 0, NOW(), NOW())
    `;

    const realNowMs = Date.now();
    try {
      // 1. Skew Node Date -2 hours behind PostgreSQL NOW(): failure backoff must still use DB NOW() + 30s.
      vi.useFakeTimers({ toFake: ['Date'], now: realNowMs - 2 * 60 * 60 * 1000 });
      const failOutcome = await processDocumentDeletionTasks(
        prisma,
        controlledStorage,
        docId,
        userId,
        { forceDirect: true },
      );
      expect(failOutcome).toEqual({ remaining: 1, activeClaimCount: 0, purged: false });

      const retryCheckRows = await prisma.$queryRaw<
        Array<{
          attempts: number;
          in_expected_db_window: boolean;
        }>
      >`
        SELECT
          attempts,
          (
            next_retry_at > NOW() + interval '20 seconds'
            AND next_retry_at <= NOW() + interval '40 seconds'
          ) AS in_expected_db_window
        FROM storage_deletion_tasks
        WHERE document_id = ${docId}::uuid
      `;
      expect(retryCheckRows[0]?.attempts).toBe(1);
      expect(retryCheckRows[0]?.in_expected_db_window).toBe(true);

      // 2. Skew Node Date +2 hours ahead of PostgreSQL NOW(): reconciliation without options.now must NOT
      // treat the DB-future task as due or reset backoff prematurely.
      vi.setSystemTime(realNowMs + 2 * 60 * 60 * 1000);
      const earlyReport = await reconcileStorageAndDeletions(
        prisma,
        storageRoot,
        controlledStorage,
      );
      expect(earlyReport.retriedDocuments).toBe(0);
      expect(earlyReport.finalizedDocuments).toBe(0);

      // 3. Make task due in PostgreSQL NOW(), skew Node Date -2 hours behind: reconciliation must STILL
      // find and purge it via DB NOW() (and remains idempotent on a repeat pass).
      await prisma.$executeRaw`
        UPDATE storage_deletion_tasks
        SET next_retry_at = NOW() - interval '2 seconds'
        WHERE document_id = ${docId}::uuid
      `;
      shouldFail = false;
      vi.setSystemTime(realNowMs - 2 * 60 * 60 * 1000);

      const dueReport = await reconcileStorageAndDeletions(prisma, storageRoot, controlledStorage);
      expect(dueReport.retriedDocuments).toBe(1);
      expect(dueReport.finalizedDocuments).toBe(1);
      expect(await prisma.document.count({ where: { id: docId } })).toBe(0);
      expect(await prisma.storageDeletionTask.count({ where: { documentId: docId } })).toBe(0);

      const repeatReport = await reconcileStorageAndDeletions(
        prisma,
        storageRoot,
        controlledStorage,
      );
      expect(repeatReport.retriedDocuments).toBe(0);
      expect(repeatReport.finalizedDocuments).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
