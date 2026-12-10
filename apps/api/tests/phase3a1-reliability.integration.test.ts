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
});
