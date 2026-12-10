import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import { createPrismaClient } from '../src/db/prisma.js';
import { reconcileStorageAndDeletions } from '../src/services/reconciliation.service.js';
import {
  createLocalStorageBackend,
  ensureStorageDirectories,
  resolveStoragePath,
  type StorageBackend,
} from '../src/services/storage/local-storage.service.js';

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
    INGEST_MAX_USER_OUTSTANDING: '3',
    ...overrides,
  });
}

function makePdfBuffer(marker = 'DocuChat Test PDF'): Buffer {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n% ${marker}\n%%EOF\n`,
    'utf8',
  );
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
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

async function registerAndGetCookie(
  app: ReturnType<typeof createApp>,
  email: string,
): Promise<{ cookie: string; userId: string }> {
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

describe('Phase 3A: Migration, Storage, Upload Admission, and Permanent Deletion', () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await resetTestDatabase();
    storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'docuchat-p3a-'));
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

  it('1. verifies Phase 3A migration SQL metadata backfill and schema constraints in an isolated schema', async () => {
    const schemaName = `p3a_mig_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const migrationsDir = path.resolve(
      path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
      '../prisma/migrations',
    );

    const mig1 = await fs.readFile(
      path.join(migrationsDir, '20261210142452_init/migration.sql'),
      'utf8',
    );
    const mig2 = await fs.readFile(
      path.join(migrationsDir, '20261210145300_active_version_parent_integrity/migration.sql'),
      'utf8',
    );
    const mig3 = await fs.readFile(
      path.join(migrationsDir, '20261210150000_phase3a_storage_queue_deletion/migration.sql'),
      'utf8',
    );

    const parsedUrl = new URL(testDatabaseUrl);
    parsedUrl.searchParams.set('schema', schemaName);
    const isolatedUrl = parsedUrl.toString();
    const migPrisma = createPrismaClient(isolatedUrl);

    try {
      await migPrisma.$executeRawUnsafe(`CREATE SCHEMA "${schemaName}"`);
      await migPrisma.$executeRawUnsafe(`SET search_path TO "${schemaName}", public`);

      for (const stmt of [...mig1.split(';'), ...mig2.split(';')]) {
        const sql = stmt.trim();
        if (sql.length > 0) {
          await migPrisma.$executeRawUnsafe(sql);
        }
      }

      // Seed legacy user, document, and pre-3A document_version row before running migration 3
      const uid = randomUUID();
      const did = randomUUID();
      const vid = randomUUID();
      await migPrisma.$executeRawUnsafe(
        `INSERT INTO "${schemaName}".users (id, email, password_hash, updated_at) VALUES ('${uid}', 'mig@example.com', 'hash', NOW())`,
      );
      await migPrisma.$executeRawUnsafe(
        `INSERT INTO "${schemaName}".documents (id, user_id, title, original_filename, mime_type, file_size, updated_at) VALUES ('${did}', '${uid}', 'Legacy', 'legacy-contract.pdf', 'application/pdf', 4321, NOW())`,
      );
      await migPrisma.$executeRawUnsafe(
        `INSERT INTO "${schemaName}".document_versions (id, document_id, version_number, storage_key, content_hash) VALUES ('${vid}', '${did}', 1, 'legacy/key.pdf', 'abc')`,
      );

      for (const stmt of mig3.split(';')) {
        const sql = stmt.trim();
        if (sql.length > 0) {
          await migPrisma.$executeRawUnsafe(sql);
        }
      }

      const rows = await migPrisma.$queryRawUnsafe<
        Array<{ original_filename: string; mime_type: string; file_size: number }>
      >(`SELECT original_filename, mime_type, file_size FROM "${schemaName}".document_versions WHERE id = '${vid}'`);

      expect(rows[0]).toEqual({
        original_filename: 'legacy-contract.pdf',
        mime_type: 'application/pdf',
        file_size: 4321,
      });

      const constraints = await migPrisma.$queryRawUnsafe<Array<{ indexname: string }>>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = '${schemaName}' AND tablename = 'document_versions' AND indexname = 'document_versions_document_id_version_number_key'`,
      );
      expect(constraints).toHaveLength(1);
    } finally {
      await migPrisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(
        () => undefined,
      );
      await migPrisma.$disconnect();
    }
  });

  it('2. validates PDF magic bytes, blocks MIME spoofing, sanitizes filenames, and stores securely', async () => {
    const app = createApp({ prisma, env: makeTestEnv(storageRoot), rateLimit: { enabled: false } });
    const { cookie, userId } = await registerAndGetCookie(app, 'upload@example.com');

    // Non-PDF text file rejected
    await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', Buffer.from('plain text'), { filename: 'notes.txt', contentType: 'text/plain' })
      .expect(400);

    // MIME-spoofed HTML claiming application/pdf rejected
    const spoofRes = await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', Buffer.from('<html>not a pdf</html>'), {
        filename: 'spoofed.pdf',
        contentType: 'application/pdf',
      });
    expect(spoofRes.status).toBe(400);
    expect(spoofRes.body.error.code).toBe('INVALID_FILE_TYPE');

    expect(await prisma.document.count()).toBe(0);
    expect(await listAllFilesRecursively(storageRoot)).toEqual([]);

    // Valid PDF upload with path-traversal filename is sanitized and stored safely
    const pdf = makePdfBuffer('valid-upload');
    const okRes = await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .field('title', 'Quarterly Policy')
      .attach('file', pdf, {
        filename: '../../etc/passwd.pdf',
        contentType: 'application/octet-stream',
      });

    expect(okRes.status).toBe(201);
    expect(okRes.body.document.title).toBe('Quarterly Policy');
    expect(okRes.body.document.originalFilename).toBe('passwd.pdf');
    expect(okRes.body.version.processingStatus).toBe('PENDING');
    expect(okRes.body.version.contentHash).toBe(sha256(pdf));

    const dbVer = await prisma.documentVersion.findUnique({
      where: { id: okRes.body.version.id as string },
    });
    expect(dbVer).not.toBeNull();
    expect(dbVer!.storageKey.startsWith(`${userId}/${okRes.body.document.id}/`)).toBe(true);

    const diskPath = resolveStoragePath(storageRoot, dbVer!.storageKey);
    const diskBytes = await fs.readFile(diskPath);
    expect(diskBytes.equals(pdf)).toBe(true);

    // Staging _tmp directory must be empty
    const tmpFiles = await listAllFilesRecursively(path.join(storageRoot, '_tmp'));
    expect(tmpFiles).toEqual([]);
  });

  it('3. enforces file-size limit (413) and cleans temporary files', async () => {
    const app = createApp({
      prisma,
      env: makeTestEnv(storageRoot, { MAX_UPLOAD_BYTES: '1024' }),
      rateLimit: { enabled: false },
    });
    const { cookie } = await registerAndGetCookie(app, 'size@example.com');

    const oversized = Buffer.concat([
      Buffer.from('%PDF-1.4\n'),
      Buffer.alloc(2048, 'A'),
    ]);

    const res = await request(app)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', oversized, { filename: 'big.pdf', contentType: 'application/pdf' });

    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('FILE_TOO_LARGE');
    expect(await prisma.document.count()).toBe(0);
    expect(await listAllFilesRecursively(storageRoot)).toEqual([]);
  });

  it('4. enforces authentication and strict cross-user isolation on upload, versions, download, and delete', async () => {
    const app = createApp({ prisma, env: makeTestEnv(storageRoot), rateLimit: { enabled: false } });
    const pdf = makePdfBuffer('private-doc');

    // Unauthenticated
    await request(app)
      .post('/documents')
      .set('Origin', 'http://localhost:3000')
      .attach('file', pdf, { filename: 'doc.pdf', contentType: 'application/pdf' })
      .expect(401);

    const userA = await registerAndGetCookie(app, 'alice@example.com');
    const userB = await registerAndGetCookie(app, 'bob@example.com');

    const uploadA = await request(app)
      .post('/documents')
      .set('Cookie', userA.cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', pdf, { filename: 'alice.pdf', contentType: 'application/pdf' })
      .expect(201);

    const docId = uploadA.body.document.id as string;
    const versionId = uploadA.body.version.id as string;

    // Owner download succeeds with secure headers
    const downloadA = await request(app)
      .get(`/documents/${docId}/versions/${versionId}/file`)
      .set('Cookie', userA.cookie);
    expect(downloadA.status).toBe(200);
    expect(downloadA.headers['content-type']).toContain('application/pdf');
    expect(downloadA.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.from(downloadA.body).equals(pdf)).toBe(true);

    // User B cannot access, list versions, replace, download, or delete User A's document
    const listB = await request(app).get('/documents').set('Cookie', userB.cookie).expect(200);
    expect(listB.body.documents).toEqual([]);

    await request(app).get(`/documents/${docId}`).set('Cookie', userB.cookie).expect(404);
    await request(app).get(`/documents/${docId}/versions`).set('Cookie', userB.cookie).expect(404);
    await request(app)
      .get(`/documents/${docId}/versions/${versionId}/file`)
      .set('Cookie', userB.cookie)
      .expect(404);
    await request(app)
      .post(`/documents/${docId}/versions`)
      .set('Cookie', userB.cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('hijack'), { filename: 'hijack.pdf', contentType: 'application/pdf' })
      .expect(404);
    await request(app)
      .delete(`/documents/${docId}`)
      .set('Cookie', userB.cookie)
      .set('Origin', 'http://localhost:3000')
      .expect(404);

    // User A's DB row & file remain intact
    expect(await prisma.document.count({ where: { id: docId } })).toBe(1);
    expect(await listAllFilesRecursively(storageRoot)).toHaveLength(1);
  });

  it('5. enforces atomic per-user (3) and global (4) queue limits under concurrent uploads', async () => {
    const app = createApp({
      prisma,
      env: makeTestEnv(storageRoot, {
        INGEST_MAX_GLOBAL_QUEUED: '4',
        INGEST_MAX_USER_OUTSTANDING: '3',
      }),
      rateLimit: { enabled: false },
    });

    const userA = await registerAndGetCookie(app, 'queue-a@example.com');
    const userB = await registerAndGetCookie(app, 'queue-b@example.com');

    // User A fires 5 concurrent uploads -> max 3 admitted, 2 get 429
    const responsesA = await Promise.all(
      [1, 2, 3, 4, 5].map((i) =>
        request(app)
          .post('/documents')
          .set('Cookie', userA.cookie)
          .set('Origin', 'http://localhost:3000')
          .attach('file', makePdfBuffer(`userA-${i}`), {
            filename: `a-${i}.pdf`,
            contentType: 'application/pdf',
          }),
      ),
    );

    const okA = responsesA.filter((r) => r.status === 201);
    const rejectedA = responsesA.filter((r) => r.status === 429);
    expect(okA).toHaveLength(3);
    expect(rejectedA).toHaveLength(2);
    expect(rejectedA.every((r) => r.body.error.code === 'TOO_MANY_PROCESSING_JOBS')).toBe(true);

    // User B fires 3 concurrent uploads against remaining global capacity (4 - 3 = 1)
    const responsesB = await Promise.all(
      [1, 2, 3].map((i) =>
        request(app)
          .post('/documents')
          .set('Cookie', userB.cookie)
          .set('Origin', 'http://localhost:3000')
          .attach('file', makePdfBuffer(`userB-${i}`), {
            filename: `b-${i}.pdf`,
            contentType: 'application/pdf',
          }),
      ),
    );

    const okB = responsesB.filter((r) => r.status === 201);
    const rejectedB = responsesB.filter((r) => r.status === 503);
    expect(okB).toHaveLength(1);
    expect(rejectedB).toHaveLength(2);
    expect(rejectedB.every((r) => r.body.error.code === 'INGEST_QUEUE_FULL')).toBe(true);

    // Total PENDING rows and permanent files match exact admitted count (4), no leaked rejected files
    expect(await prisma.documentVersion.count({ where: { processingStatus: 'PENDING' } })).toBe(4);
    expect(await listAllFilesRecursively(storageRoot)).toHaveLength(4);
  });

  it('6. handles concurrent replacement uploads, version numbering, and duplicate policies', async () => {
    const app = createApp({ prisma, env: makeTestEnv(storageRoot), rateLimit: { enabled: false } });
    const user = await registerAndGetCookie(app, 'replace@example.com');
    const pdf1 = makePdfBuffer('version-1');

    // Uploading identical PDF as a NEW document is allowed
    const doc1Res = await request(app)
      .post('/documents')
      .set('Cookie', user.cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', pdf1, { filename: 'v1.pdf', contentType: 'application/pdf' })
      .expect(201);

    await request(app)
      .post('/documents')
      .set('Cookie', user.cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', pdf1, { filename: 'copy.pdf', contentType: 'application/pdf' })
      .expect(201);

    const docId = doc1Res.body.document.id as string;
    const v1Id = doc1Res.body.version.id as string;

    // Simulate v1 promoted to READY so replacement can proceed
    await prisma.documentVersion.update({
      where: { id: v1Id },
      data: { processingStatus: 'READY', processedAt: new Date() },
    });
    await prisma.document.update({
      where: { id: docId },
      data: { activeVersionId: v1Id },
    });

    // Duplicate upload to the SAME document is rejected with 409 DUPLICATE_VERSION
    const dupRes = await request(app)
      .post(`/documents/${docId}/versions`)
      .set('Cookie', user.cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', pdf1, { filename: 'v1-again.pdf', contentType: 'application/pdf' });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.error.code).toBe('DUPLICATE_VERSION');

    // Two concurrent replacement uploads: exactly one succeeds (v2), one rejects (409 VERSION_ALREADY_PROCESSING)
    const [r1, r2] = await Promise.all([
      request(app)
        .post(`/documents/${docId}/versions`)
        .set('Cookie', user.cookie)
        .set('Origin', 'http://localhost:3000')
        .attach('file', makePdfBuffer('version-2-a'), {
          filename: 'v2a.pdf',
          contentType: 'application/pdf',
        }),
      request(app)
        .post(`/documents/${docId}/versions`)
        .set('Cookie', user.cookie)
        .set('Origin', 'http://localhost:3000')
        .attach('file', makePdfBuffer('version-2-b'), {
          filename: 'v2b.pdf',
          contentType: 'application/pdf',
        }),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([202, 409]);
    const winner = r1.status === 202 ? r1 : r2;
    const loser = r1.status === 409 ? r1 : r2;
    expect(winner.body.version.versionNumber).toBe(2);
    expect(winner.body.document.activeVersionId).toBe(v1Id); // previous active version preserved
    expect(loser.body.error.code).toBe('VERSION_ALREADY_PROCESSING');

    const versions = await prisma.documentVersion.findMany({
      where: { documentId: docId },
      orderBy: { versionNumber: 'asc' },
    });
    expect(versions.map((v) => v.versionNumber)).toEqual([1, 2]);
  });

  it('7. blocks path traversal attempts in resolveStoragePath', () => {
    const badKeys = [
      '../escape.pdf',
      'u/d/../../escape.pdf',
      '/abs/path.pdf',
      'C:\\win\\path.pdf',
      'u/d/bad\0.pdf',
    ];
    for (const badKey of badKeys) {
      let caught: unknown;
      try {
        resolveStoragePath(storageRoot, badKey);
      } catch (err) {
        caught = err;
      }
      expect(caught).toMatchObject({ statusCode: 400, code: 'INVALID_STORAGE_PATH' });
    }
  });

  it('8. cleans moved permanent file when DB transaction fails after file movement', async () => {
    const app = createApp({ prisma, env: makeTestEnv(storageRoot), rateLimit: { enabled: false } });
    const user = await registerAndGetCookie(app, 'dberr-upload@example.com');

    vi.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('Simulated DB outage'));

    const res = await request(app)
      .post('/documents')
      .set('Cookie', user.cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('rollback-me'), {
        filename: 'fail.pdf',
        contentType: 'application/pdf',
      });

    expect(res.status).toBe(500);
    expect(await prisma.document.count()).toBe(0);
    expect(await prisma.documentVersion.count()).toBe(0);
    expect(await listAllFilesRecursively(storageRoot)).toEqual([]);
  });

  it('9. permanently deletes document, versions, chunks, message sources, and files while flagging affected messages', async () => {
    const app = createApp({ prisma, env: makeTestEnv(storageRoot), rateLimit: { enabled: false } });
    const user = await registerAndGetCookie(app, 'delete-full@example.com');

    const up = await request(app)
      .post('/documents')
      .set('Cookie', user.cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('del-v1'), { filename: 'v1.pdf', contentType: 'application/pdf' })
      .expect(201);
    const docId = up.body.document.id as string;
    const v1Id = up.body.version.id as string;

    // Promote v1, add v2, chunk, and conversation citation
    await prisma.documentVersion.update({
      where: { id: v1Id },
      data: { processingStatus: 'READY', processedAt: new Date() },
    });
    await prisma.document.update({ where: { id: docId }, data: { activeVersionId: v1Id } });

    const up2 = await request(app)
      .post(`/documents/${docId}/versions`)
      .set('Cookie', user.cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('del-v2'), { filename: 'v2.pdf', contentType: 'application/pdf' })
      .expect(202);
    const v2Id = up2.body.version.id as string;

    const chunk = await prisma.documentChunk.create({
      data: {
        documentVersionId: v1Id,
        chunkIndex: 0,
        content: 'Important clause',
        pageStart: 1,
        pageEnd: 1,
      },
    });
    const conv = await prisma.conversation.create({
      data: { userId: user.userId, title: 'Review' },
    });
    const msg = await prisma.message.create({
      data: { conversationId: conv.id, role: 'ASSISTANT', content: 'Clause says...' },
    });
    await prisma.messageSource.create({
      data: {
        messageId: msg.id,
        documentChunkId: chunk.id,
        documentId: docId,
        documentVersionId: v1Id,
        documentTitle: 'del-v1',
        pageStart: 1,
        pageEnd: 1,
        quoteSnippet: 'Important clause',
        rank: 1,
      },
    });

    expect(await listAllFilesRecursively(storageRoot)).toHaveLength(2);

    const delRes = await request(app)
      .delete(`/documents/${docId}`)
      .set('Cookie', user.cookie)
      .set('Origin', 'http://localhost:3000');
    expect(delRes.status).toBe(200);
    expect(delRes.body).toEqual({ deleted: true, id: docId });

    expect(await prisma.document.count({ where: { id: docId } })).toBe(0);
    expect(await prisma.documentVersion.count({ where: { documentId: docId } })).toBe(0);
    expect(await prisma.documentChunk.count({ where: { documentVersionId: { in: [v1Id, v2Id] } } })).toBe(0);
    expect(await prisma.messageSource.count({ where: { messageId: msg.id } })).toBe(0);
    expect(await prisma.storageDeletionTask.count({ where: { documentId: docId } })).toBe(0);

    // Conversation & message preserved with hasDeletedSources = true
    const preservedMsg = await prisma.message.findUnique({ where: { id: msg.id } });
    expect(preservedMsg).not.toBeNull();
    expect(preservedMsg!.hasDeletedSources).toBe(true);

    // Physical files removed
    expect(await listAllFilesRecursively(storageRoot)).toEqual([]);
  });

  it('10. handles partial unlink failure, tombstoning, repeated deletion, and missing-file idempotency', async () => {
    const realStorage = createLocalStorageBackend(storageRoot);
    let failFirstVersionUnlink = true;
    let blockedKey = '';

    const flakyStorage: StorageBackend = {
      async unlinkStorageKey(storageKey) {
        if (failFirstVersionUnlink && storageKey === blockedKey) {
          throw new Error('EBUSY: file locked');
        }
        return realStorage.unlinkStorageKey(storageKey);
      },
      removeEmptyDocumentDir: realStorage.removeEmptyDocumentDir,
    };

    const app = createApp({
      prisma,
      env: makeTestEnv(storageRoot),
      rateLimit: { enabled: false },
      storage: flakyStorage,
    });
    const user = await registerAndGetCookie(app, 'partial-del@example.com');

    const up = await request(app)
      .post('/documents')
      .set('Cookie', user.cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('locked-v1'), {
        filename: 'locked.pdf',
        contentType: 'application/pdf',
      })
      .expect(201);
    const docId = up.body.document.id as string;
    const v1Id = up.body.version.id as string;

    await prisma.documentVersion.update({
      where: { id: v1Id },
      data: { processingStatus: 'READY', processedAt: new Date() },
    });
    await prisma.document.update({ where: { id: docId }, data: { activeVersionId: v1Id } });

    const up2 = await request(app)
      .post(`/documents/${docId}/versions`)
      .set('Cookie', user.cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('removable-v2'), {
        filename: 'v2.pdf',
        contentType: 'application/pdf',
      })
      .expect(202);
    const v2Id = up2.body.version.id as string;

    const v1 = await prisma.documentVersion.findUniqueOrThrow({ where: { id: v1Id } });
    const v2 = await prisma.documentVersion.findUniqueOrThrow({ where: { id: v2Id } });
    blockedKey = v1.storageKey;

    // First delete: v2 unlinks, v1 fails -> 500 PARTIAL_DELETION_FAILED
    const del1 = await request(app)
      .delete(`/documents/${docId}`)
      .set('Cookie', user.cookie)
      .set('Origin', 'http://localhost:3000');
    expect(del1.status).toBe(500);
    expect(del1.body.error.code).toBe('PARTIAL_DELETION_FAILED');

    // Document is tombstoned & inaccessible
    const tombstoned = await prisma.document.findUnique({ where: { id: docId } });
    expect(tombstoned?.status).toBe('DELETED');
    expect(tombstoned?.deletedAt).not.toBeNull();
    expect(tombstoned?.activeVersionId).toBeNull();
    await request(app).get(`/documents/${docId}`).set('Cookie', user.cookie).expect(404);
    const listAfter = await request(app).get('/documents').set('Cookie', user.cookie).expect(200);
    expect(listAfter.body.documents).toEqual([]);

    const taskV1 = await prisma.storageDeletionTask.findUnique({
      where: { storageKey: v1.storageKey },
    });
    const taskV2 = await prisma.storageDeletionTask.findUnique({
      where: { storageKey: v2.storageKey },
    });
    expect(taskV1?.completedAt).toBeNull();
    expect(taskV1?.attempts).toBe(1);
    expect(taskV2?.completedAt).not.toBeNull();

    // Repeated DELETE while still locked increments attempts cleanly
    const del2 = await request(app)
      .delete(`/documents/${docId}`)
      .set('Cookie', user.cookie)
      .set('Origin', 'http://localhost:3000');
    expect(del2.status).toBe(500);
    const taskV1Retry = await prisma.storageDeletionTask.findUnique({
      where: { storageKey: v1.storageKey },
    });
    expect(taskV1Retry?.attempts).toBe(2);

    // Simulate file already missing on disk (missing-file idempotency) + heal lock
    failFirstVersionUnlink = false;
    await fs.unlink(resolveStoragePath(storageRoot, v1.storageKey));

    const del3 = await request(app)
      .delete(`/documents/${docId}`)
      .set('Cookie', user.cookie)
      .set('Origin', 'http://localhost:3000');
    expect(del3.status).toBe(200);
    expect(del3.body).toEqual({ deleted: true, id: docId });

    expect(await prisma.document.count({ where: { id: docId } })).toBe(0);
    expect(await prisma.storageDeletionTask.count({ where: { documentId: docId } })).toBe(0);
    expect(await listAllFilesRecursively(storageRoot)).toEqual([]);
  });

  it('11. reconciles stale _tmp, .part, and aged orphan files without touching valid or task-backed files', async () => {
    const app = createApp({ prisma, env: makeTestEnv(storageRoot), rateLimit: { enabled: false } });
    const user = await registerAndGetCookie(app, 'reconcile@example.com');

    // Valid uploaded file (aged artificially to 30m) must NEVER be deleted
    const up = await request(app)
      .post('/documents')
      .set('Cookie', user.cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', makePdfBuffer('keep-valid'), {
        filename: 'keep.pdf',
        contentType: 'application/pdf',
      })
      .expect(201);
    const validVer = await prisma.documentVersion.findUniqueOrThrow({
      where: { id: up.body.version.id as string },
    });
    const validPath = resolveStoragePath(storageRoot, validVer.storageKey);
    const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000);
    await fs.utimes(validPath, thirtyMinAgo, thirtyMinAgo);

    // File tracked by an outstanding StorageDeletionTask (nextRetryAt in future) must NOT be deleted as orphan
    const taskDocId = randomUUID();
    const taskKey = `${user.userId}/${taskDocId}/${randomUUID()}.pdf`;
    const taskPath = resolveStoragePath(storageRoot, taskKey);
    await fs.mkdir(path.dirname(taskPath), { recursive: true });
    await fs.writeFile(taskPath, makePdfBuffer('task-backed'));
    await fs.utimes(taskPath, thirtyMinAgo, thirtyMinAgo);
    await prisma.storageDeletionTask.create({
      data: {
        documentId: taskDocId,
        userId: user.userId,
        storageKey: taskKey,
        nextRetryAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });

    // Aged _tmp vs fresh _tmp
    const staleTmp = path.join(storageRoot, '_tmp', 'stale.tmp');
    const freshTmp = path.join(storageRoot, '_tmp', 'fresh.tmp');
    await fs.writeFile(staleTmp, 'old');
    await fs.writeFile(freshTmp, 'new');
    await fs.utimes(staleTmp, thirtyMinAgo, thirtyMinAgo);

    // Aged .part vs fresh .part
    const partDir = path.join(storageRoot, user.userId, randomUUID());
    await fs.mkdir(partDir, { recursive: true });
    const stalePart = path.join(partDir, 'broken.pdf.part');
    const freshPart = path.join(partDir, 'copying.pdf.part');
    await fs.writeFile(stalePart, 'part-old');
    await fs.writeFile(freshPart, 'part-new');
    await fs.utimes(stalePart, thirtyMinAgo, thirtyMinAgo);

    // Aged unreferenced canonical orphan vs fresh unreferenced canonical file
    const agedOrphan = path.join(partDir, 'orphan-aged.pdf');
    const freshUnref = path.join(partDir, 'inflight-fresh.pdf');
    await fs.writeFile(agedOrphan, makePdfBuffer('orphan-old'));
    await fs.writeFile(freshUnref, makePdfBuffer('inflight'));
    await fs.utimes(agedOrphan, thirtyMinAgo, thirtyMinAgo);

    const report = await reconcileStorageAndDeletions(
      prisma,
      storageRoot,
      createLocalStorageBackend(storageRoot),
    );

    expect(report).toEqual({
      retriedDocuments: 0,
      finalizedDocuments: 0,
      cleanedTempFiles: 1,
      cleanedPartFiles: 1,
      cleanedOrphanFiles: 1,
    });

    // Verify expected files deleted vs preserved
    await expect(fs.access(staleTmp)).rejects.toThrow();
    await expect(fs.access(stalePart)).rejects.toThrow();
    await expect(fs.access(agedOrphan)).rejects.toThrow();

    await expect(fs.access(freshTmp)).resolves.toBeUndefined();
    await expect(fs.access(freshPart)).resolves.toBeUndefined();
    await expect(fs.access(freshUnref)).resolves.toBeUndefined();
    await expect(fs.access(validPath)).resolves.toBeUndefined();
    await expect(fs.access(taskPath)).resolves.toBeUndefined();
  });
});
