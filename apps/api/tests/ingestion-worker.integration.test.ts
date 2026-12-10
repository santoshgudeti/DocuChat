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
  EmbeddingError,
  type EmbeddingProvider,
} from '../src/services/ingestion/embedding.service.js';
import {
  LeaseOrDocumentLostError,
  claimNextIngestionJobs,
  createIngestionWorker,
  promoteDocumentVersionAtomically,
  recordFencedJobFailure,
  renewJobLeaseHeartbeat,
  type IngestionWorker,
} from '../src/services/ingestion/ingestion-worker.service.js';
import { reconcileStorageAndDeletions } from '../src/services/reconciliation.service.js';
import {
  createLocalStorageBackend,
  ensureStorageDirectories,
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
    INGEST_MAX_USER_OUTSTANDING: '5',
    INGEST_WORKER_CONCURRENCY: '2',
    ...overrides,
  });
}

function escapePdfLiteral(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function buildValidPdfBuffer(pages: string[][]): Buffer {
  const objects: Array<{ id: number; body: string }> = [];
  const pageIds: number[] = [];
  let nextId = 4;

  for (const lines of pages) {
    const pageId = nextId++;
    const contentId = nextId++;
    pageIds.push(pageId);

    const cmds = ['BT', '/F1 12 Tf'];
    let y = 740;
    for (const line of lines) {
      cmds.push(`1 0 0 1 72 ${y} Tm (${escapePdfLiteral(line)}) Tj`);
      y -= 18;
    }
    cmds.push('ET');
    const stream = cmds.join('\n');

    objects.push({
      id: pageId,
      body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`,
    });
    objects.push({
      id: contentId,
      body: `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
    });
  }

  const allObjects = [
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    {
      id: 2,
      body: `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`,
    },
    { id: 3, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
    ...objects,
  ].sort((a, b) => a.id - b.id);

  const parts = ['%PDF-1.4\n'];
  const offsets = [0];
  let byteOffset = Buffer.byteLength(parts[0]!, 'latin1');

  for (const obj of allObjects) {
    const raw = `${obj.id} 0 obj\n${obj.body}\nendobj\n`;
    offsets[obj.id] = byteOffset;
    parts.push(raw);
    byteOffset += Buffer.byteLength(raw, 'latin1');
  }

  const xrefOffset = byteOffset;
  const count = allObjects.length + 1;
  parts.push(`xref\n0 ${count}\n0000000000 65535 f \n`);
  for (let i = 1; i < count; i += 1) {
    parts.push(`${String(offsets[i]!).padStart(10, '0')} 00000 n \n`);
  }
  parts.push(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  return Buffer.from(parts.join(''), 'latin1');
}

function makeDeterministicVector(seed: number): number[] {
  const vec = new Array<number>(768).fill(0);
  vec[seed % 768] = 1;
  vec[(seed + 7) % 768] = 0.5;
  const norm = Math.sqrt(vec.reduce((sum, v) => sum + v * v, 0));
  return vec.map((v) => v / norm);
}

function makeDeterministicProvider(): EmbeddingProvider {
  return {
    model: 'gemini-embedding-001',
    dimensions: 768,
    async embedDocuments(texts) {
      return texts.map((_, idx) => makeDeterministicVector(idx));
    },
  };
}

function extractSessionCookie(setCookieHeader: string[] | string | undefined): string {
  const headers = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  const match = headers.find((cookie) => cookie.startsWith('docuchat_session='));
  if (!match) {
    throw new Error('Expected session cookie');
  }
  return match.split(';')[0]!;
}

async function registerUser(app: ReturnType<typeof createApp>, email: string) {
  const res = await request(app)
    .post('/auth/register')
    .set('Origin', 'http://localhost:3000')
    .send({ email, password: 'StrongPassword123!' });
  expect(res.status).toBe(201);
  return {
    cookie: extractSessionCookie(res.headers['set-cookie']),
    userId: res.body.user.id as string,
  };
}

async function resetTestDatabase() {
  await prisma.storageDeletionTask.deleteMany();
  await prisma.messageSource.deleteMany();
  await prisma.message.deleteMany();
  await prisma.conversation.deleteMany();
  await prisma.documentChunk.deleteMany();
  await prisma.document.updateMany({ data: { activeVersionId: null } });
  await prisma.documentVersion.deleteMany();
  await prisma.document.deleteMany();
  await prisma.session.deleteMany();
  await prisma.user.deleteMany();
}

describe('Phase 3B.3: Durable Ingestion Worker, Leases, Recovery & Atomic Promotion', () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  beforeEach(async () => {
    await resetTestDatabase();
    storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'docuchat-p3b3-'));
    await ensureStorageDirectories(storageRoot);
  });

  afterAll(async () => {
    await resetTestDatabase();
    if (storageRoot) {
      await fs.rm(storageRoot, { recursive: true, force: true }).catch(() => undefined);
    }
    await prisma.$disconnect();
  });

  function buildWorker(
    embeddingProvider: EmbeddingProvider,
    overrides: Partial<Parameters<typeof createIngestionWorker>[0]> = {},
  ): IngestionWorker {
    const storage = createLocalStorageBackend(storageRoot);
    return createIngestionWorker({
      prisma,
      storage,
      embeddingProvider,
      maxUploadBytes: 1048576,
      maxPages: 50,
      maxChunks: 500,
      maxExtractedChars: 200_000,
      jobTimeoutMs: 10_000,
      concurrency: 2,
      leaseMs: 10_000,
      heartbeatIntervalMs: 2_000,
      pollIntervalMs: 5_000,
      maxAttempts: 3,
      retryBaseDelayMs: 50,
      retryMaxDelayMs: 200,
      ...overrides,
    });
  }

  it('ingests an uploaded PDF end-to-end through READY and activeVersionId promotion with user isolation', async () => {
    const storage = createLocalStorageBackend(storageRoot);
    const worker = buildWorker(makeDeterministicProvider());
    const env = makeTestEnv(storageRoot);
    const app = createApp({
      prisma,
      env,
      storage,
      rateLimit: { enabled: false },
      onDocumentQueued: () => worker.notifyNewJob(),
    });

    const userA = await registerUser(app, 'alice-ingest@example.com');
    const userB = await registerUser(app, 'bob-ingest@example.com');

    const pdf = buildValidPdfBuffer([
      ['DocuChat Phase 3B End-to-End Test Page 1', 'Revenue increased cleanly in Q1.'],
      ['DocuChat Phase 3B End-to-End Test Page 2', 'Margin expanded across regions.'],
    ]);

    const uploadRes = await request(app)
      .post('/documents')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', userA.cookie)
      .attach('file', pdf, { filename: 'q1-report.pdf', contentType: 'application/pdf' });

    expect(uploadRes.status).toBe(201);
    const docId = uploadRes.body.document.id as string;
    const versionId = uploadRes.body.version.id as string;

    await worker.waitForIdle();
    await worker.stop();

    const detailRes = await request(app)
      .get(`/documents/${docId}`)
      .set('Cookie', userA.cookie);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.document.activeVersionId).toBe(versionId);
    expect(detailRes.body.document.activeVersion.processingStatus).toBe('READY');
    expect(detailRes.body.document.activeVersion.pageCount).toBe(2);

    const chunkRows = await prisma.$queryRaw<Array<{ dims: number; content: string }>>`
      SELECT vector_dims(embedding)::int AS dims, content
      FROM document_chunks
      WHERE document_version_id = ${versionId}::uuid
      ORDER BY chunk_index ASC
    `;
    expect(chunkRows.length).toBeGreaterThanOrEqual(1);
    expect(chunkRows[0]!.dims).toBe(768);
    expect(chunkRows[0]!.content).toContain('DocuChat Phase 3B End-to-End Test Page 1');

    // Cross-user isolation: User B cannot access User A's processed document or download
    const userBDoc = await request(app).get(`/documents/${docId}`).set('Cookie', userB.cookie);
    expect(userBDoc.status).toBe(404);
  });

  it('preserves existing active version (v1) when a replacement upload (v2) fails ingestion', async () => {
    const storage = createLocalStorageBackend(storageRoot);
    const worker = buildWorker(makeDeterministicProvider());
    const env = makeTestEnv(storageRoot);
    const app = createApp({
      prisma,
      env,
      storage,
      rateLimit: { enabled: false },
      onDocumentQueued: () => worker.notifyNewJob(),
    });

    const user = await registerUser(app, 'replace@example.com');
    const v1Pdf = buildValidPdfBuffer([['Valid v1 document content for retention check.']]);
    const createRes = await request(app)
      .post('/documents')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', user.cookie)
      .attach('file', v1Pdf, { filename: 'policy-v1.pdf', contentType: 'application/pdf' });
    expect(createRes.status).toBe(201);

    const docId = createRes.body.document.id as string;
    const v1Id = createRes.body.version.id as string;
    await worker.waitForIdle();

    // Upload corrupt PDF bytes (passes %PDF- upload check, fails PDF.js extraction permanently)
    const corruptV2 = Buffer.from('%PDF-1.4\nnot valid xref or catalog garbage data', 'utf8');
    const replaceRes = await request(app)
      .post(`/documents/${docId}/versions`)
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', user.cookie)
      .attach('file', corruptV2, { filename: 'policy-v2.pdf', contentType: 'application/pdf' });
    expect(replaceRes.status).toBe(202);
    const v2Id = replaceRes.body.version.id as string;

    await worker.waitForIdle();
    await worker.stop();

    const doc = await prisma.document.findUniqueOrThrow({ where: { id: docId } });
    expect(doc.activeVersionId).toBe(v1Id);

    const v2 = await prisma.documentVersion.findUniqueOrThrow({ where: { id: v2Id } });
    expect(v2.processingStatus).toBe('FAILED');
    expect(v2.errorMessage).toMatch(/corrupt|unreadable/i);
    expect(await prisma.documentChunk.count({ where: { documentVersionId: v2Id } })).toBe(0);
    expect(await prisma.documentChunk.count({ where: { documentVersionId: v1Id } })).toBeGreaterThan(0);
  });

  it('prevents two concurrent worker pools from double-claiming the same PENDING version (SKIP LOCKED)', async () => {
    const storage = createLocalStorageBackend(storageRoot);
    const workerA = buildWorker(makeDeterministicProvider(), { concurrency: 2 });
    const workerB = buildWorker(makeDeterministicProvider(), { concurrency: 2 });
    const app = createApp({
      prisma,
      env: makeTestEnv(storageRoot),
      storage,
      rateLimit: { enabled: false },
    });

    const user = await registerUser(app, 'concurrent-workers@example.com');
    const docIds: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const pdf = buildValidPdfBuffer([[`Concurrent worker job ${i}`]]);
      const res = await request(app)
        .post('/documents')
        .set('Origin', 'http://localhost:3000')
        .set('Cookie', user.cookie)
        .attach('file', pdf, { filename: `doc-${i}.pdf`, contentType: 'application/pdf' });
      expect(res.status).toBe(201);
      docIds.push(res.body.document.id as string);
    }

    const [claimedA, claimedB] = await Promise.all([
      claimNextIngestionJobs(prisma, { limit: 2, leaseMs: 10_000, maxAttempts: 3 }),
      claimNextIngestionJobs(prisma, { limit: 2, leaseMs: 10_000, maxAttempts: 3 }),
    ]);

    expect(claimedA).toHaveLength(2);
    expect(claimedB).toHaveLength(2);
    const allIds = [...claimedA, ...claimedB].map((j) => j.id);
    expect(new Set(allIds).size).toBe(4);

    // Reset back to PENDING and let both worker pools race end-to-end
    await prisma.documentVersion.updateMany({
      data: {
        processingStatus: 'PENDING',
        attemptCount: 0,
        leaseOwner: null,
        leaseExpiresAt: null,
      },
    });

    await Promise.all([workerA.drainOnce(), workerB.drainOnce()]);
    await Promise.all([workerA.waitForIdle(), workerB.waitForIdle()]);
    await Promise.all([workerA.stop(), workerB.stop()]);

    const docs = await prisma.document.findMany({ where: { id: { in: docIds } } });
    for (const doc of docs) {
      expect(doc.activeVersionId).not.toBeNull();
    }
    const versions = await prisma.documentVersion.findMany({ where: { documentId: { in: docIds } } });
    for (const ver of versions) {
      expect(ver.processingStatus).toBe('READY');
      expect(ver.attemptCount).toBe(1);
    }
  });

  it('recovers crashed expired PROCESSING leases after restart and fails exhausted expired leases cleanly', async () => {
    const storage = createLocalStorageBackend(storageRoot);
    const app = createApp({
      prisma,
      env: makeTestEnv(storageRoot),
      storage,
      rateLimit: { enabled: false },
    });

    const user = await registerUser(app, 'recovery@example.com');
    const pdf1 = buildValidPdfBuffer([['Recoverable PDF content after worker crash.']]);
    const pdf2 = buildValidPdfBuffer([['Poison PDF exhausted attempts before crash.']]);

    const up1 = await request(app)
      .post('/documents')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', user.cookie)
      .attach('file', pdf1, { filename: 'recover.pdf', contentType: 'application/pdf' });
    const up2 = await request(app)
      .post('/documents')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', user.cookie)
      .attach('file', pdf2, { filename: 'exhausted.pdf', contentType: 'application/pdf' });

    const vRecoverId = up1.body.version.id as string;
    const vExhaustedId = up2.body.version.id as string;

    // Simulate crashed workers leaving expired PROCESSING leases (PostgreSQL NOW() past)
    await prisma.$executeRaw`
      UPDATE document_versions
      SET processing_status = 'PROCESSING',
          lease_owner = 'crashed-worker-1',
          lease_expires_at = NOW() - interval '30 seconds',
          attempt_count = 1
      WHERE id = ${vRecoverId}::uuid
    `;
    await prisma.$executeRaw`
      UPDATE document_versions
      SET processing_status = 'PROCESSING',
          lease_owner = 'crashed-worker-2',
          lease_expires_at = NOW() - interval '30 seconds',
          attempt_count = 3
      WHERE id = ${vExhaustedId}::uuid
    `;

    const worker = buildWorker(makeDeterministicProvider());
    await worker.drainOnce();
    await worker.waitForIdle();
    await worker.stop();

    const recovered = await prisma.documentVersion.findUniqueOrThrow({ where: { id: vRecoverId } });
    expect(recovered.processingStatus).toBe('READY');
    expect(recovered.attemptCount).toBe(2);

    const exhausted = await prisma.documentVersion.findUniqueOrThrow({ where: { id: vExhaustedId } });
    expect(exhausted.processingStatus).toBe('FAILED');
    expect(exhausted.attemptCount).toBe(3);
    expect(exhausted.leaseOwner).toBeNull();
  });

  it('retries transient embedding errors up to 3 max attempts with backoff, then marks FAILED permanently', async () => {
    const storage = createLocalStorageBackend(storageRoot);
    const app = createApp({
      prisma,
      env: makeTestEnv(storageRoot),
      storage,
      rateLimit: { enabled: false },
    });

    const user = await registerUser(app, 'retry@example.com');
    const pdf = buildValidPdfBuffer([['Transient retry exhaustion test content.']]);
    const upload = await request(app)
      .post('/documents')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', user.cookie)
      .attach('file', pdf, { filename: 'retry.pdf', contentType: 'application/pdf' });
    const versionId = upload.body.version.id as string;

    const flakyProvider: EmbeddingProvider = {
      model: 'gemini-embedding-001',
      dimensions: 768,
      embedDocuments: vi
        .fn()
        .mockRejectedValue(
          new EmbeddingError(
            'EMBEDDING_RATE_LIMITED',
            'Rate limit hit; AIzaSecretShouldNeverLeak key=secretval',
            true,
          ),
        ),
    };

    const worker = buildWorker(flakyProvider, {
      maxAttempts: 3,
      retryBaseDelayMs: 5_000,
    });

    // Attempt 1 -> back to PENDING with future nextRetryAt
    await worker.drainOnce();
    await worker.waitForIdle();
    let ver = await prisma.documentVersion.findUniqueOrThrow({ where: { id: versionId } });
    expect(ver.processingStatus).toBe('PENDING');
    expect(ver.attemptCount).toBe(1);
    expect(ver.errorMessage).not.toContain('AIzaSecretShouldNeverLeak');
    expect(ver.errorMessage).not.toContain('secretval');

    // Attempt 2 (advance nextRetryAt to due)
    await prisma.$executeRaw`UPDATE document_versions SET next_retry_at = NOW() WHERE id = ${versionId}::uuid`;
    await worker.drainOnce();
    await worker.waitForIdle();
    ver = await prisma.documentVersion.findUniqueOrThrow({ where: { id: versionId } });
    expect(ver.processingStatus).toBe('PENDING');
    expect(ver.attemptCount).toBe(2);

    // Attempt 3 -> permanent FAILED at maxAttempts=3
    await prisma.$executeRaw`UPDATE document_versions SET next_retry_at = NOW() WHERE id = ${versionId}::uuid`;
    await worker.drainOnce();
    await worker.waitForIdle();
    ver = await prisma.documentVersion.findUniqueOrThrow({ where: { id: versionId } });
    expect(ver.processingStatus).toBe('FAILED');
    expect(ver.attemptCount).toBe(3);

    // 4th drain does not claim exhausted job
    await worker.drainOnce();
    await worker.waitForIdle();
    ver = await prisma.documentVersion.findUniqueOrThrow({ where: { id: versionId } });
    expect(ver.attemptCount).toBe(3);

    await worker.stop();
  });

  it('fails permanent embedding errors immediately on attempt 1 without retrying', async () => {
    const storage = createLocalStorageBackend(storageRoot);
    const permProvider: EmbeddingProvider = {
      model: 'gemini-embedding-001',
      dimensions: 768,
      embedDocuments: vi
        .fn()
        .mockRejectedValue(new EmbeddingError('EMBEDDING_AUTH_FAILED', 'Invalid API credentials.', false)),
    };

    const worker = buildWorker(permProvider, { maxAttempts: 3 });
    const app = createApp({
      prisma,
      env: makeTestEnv(storageRoot),
      storage,
      rateLimit: { enabled: false },
      onDocumentQueued: () => worker.notifyNewJob(),
    });

    const user = await registerUser(app, 'perm-fail@example.com');
    const pdf = buildValidPdfBuffer([['Permanent failure content check.']]);
    const upload = await request(app)
      .post('/documents')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', user.cookie)
      .attach('file', pdf, { filename: 'perm.pdf', contentType: 'application/pdf' });

    const versionId = upload.body.version.id as string;
    await worker.waitForIdle();
    await worker.stop();

    const ver = await prisma.documentVersion.findUniqueOrThrow({ where: { id: versionId } });
    expect(ver.processingStatus).toBe('FAILED');
    expect(ver.attemptCount).toBe(1);
    expect(permProvider.embedDocuments).toHaveBeenCalledTimes(1);
  });

  it('fences stale workers from renewing heartbeats, failing, or promoting after losing ownership', async () => {
    const storage = createLocalStorageBackend(storageRoot);
    const app = createApp({
      prisma,
      env: makeTestEnv(storageRoot),
      storage,
      rateLimit: { enabled: false },
    });

    const user = await registerUser(app, 'stale-fence@example.com');
    const pdf = buildValidPdfBuffer([['Stale lease fencing verification content.']]);
    const upload = await request(app)
      .post('/documents')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', user.cookie)
      .attach('file', pdf, { filename: 'fence.pdf', contentType: 'application/pdf' });
    const docId = upload.body.document.id as string;
    const versionId = upload.body.version.id as string;

    const claimed1 = await claimNextIngestionJobs(prisma, {
      limit: 1,
      leaseMs: 10_000,
      maxAttempts: 3,
    });
    expect(claimed1).toHaveLength(1);
    const staleOwner = claimed1[0]!.leaseOwner;

    // Simulate worker 1 stall beyond lease expiry; worker 2 reclaims with a fresh leaseOwner
    await prisma.$executeRaw`
      UPDATE document_versions
      SET lease_expires_at = NOW() - interval '5 seconds'
      WHERE id = ${versionId}::uuid
    `;

    const claimed2 = await claimNextIngestionJobs(prisma, {
      limit: 1,
      leaseMs: 10_000,
      maxAttempts: 3,
    });
    expect(claimed2).toHaveLength(1);
    const activeOwner = claimed2[0]!.leaseOwner;
    expect(activeOwner).not.toBe(staleOwner);

    // Stale worker cannot renew heartbeat, fail, or promote
    expect(await renewJobLeaseHeartbeat(prisma, versionId, staleOwner, 10_000)).toBe(false);
    expect(
      await recordFencedJobFailure(prisma, {
        documentVersionId: versionId,
        leaseOwner: staleOwner,
        attemptCount: 1,
        maxAttempts: 3,
        retryBaseDelayMs: 50,
        retryMaxDelayMs: 200,
        error: new Error('stale error'),
      }),
    ).toBe('FENCED');

    await expect(
      promoteDocumentVersionAtomically(prisma, {
        documentId: docId,
        documentVersionId: versionId,
        leaseOwner: staleOwner,
        pageCount: 1,
        chunks: [
          {
            chunkIndex: 0,
            content: 'Stale chunk must not persist.',
            pageStart: 1,
            pageEnd: 1,
            metadata: { hasTable: false, charLength: 29, sourcePages: [1] },
            embedding: makeDeterministicVector(0),
          },
        ],
        expectedDimensions: 768,
      }),
    ).rejects.toBeInstanceOf(LeaseOrDocumentLostError);

    // Active worker retains clean PROCESSING state and can promote atomically
    await promoteDocumentVersionAtomically(prisma, {
      documentId: docId,
      documentVersionId: versionId,
      leaseOwner: activeOwner,
      pageCount: 1,
      chunks: [
        {
          chunkIndex: 0,
          content: 'Fresh owner chunk succeeds.',
          pageStart: 1,
          pageEnd: 1,
          metadata: { hasTable: false, charLength: 27, sourcePages: [1] },
          embedding: makeDeterministicVector(1),
        },
      ],
      expectedDimensions: 768,
    });

    const doc = await prisma.document.findUniqueOrThrow({ where: { id: docId } });
    expect(doc.activeVersionId).toBe(versionId);
  });

  it('prevents tombstoned or deleted documents from being promoted during concurrent deletion', async () => {
    let signalEmbedStarted!: () => void;
    const embedStarted = new Promise<void>((resolve) => {
      signalEmbedStarted = resolve;
    });
    let releaseEmbed!: () => void;
    const embedGate = new Promise<void>((resolve) => {
      releaseEmbed = resolve;
    });

    const slowProvider: EmbeddingProvider = {
      model: 'gemini-embedding-001',
      dimensions: 768,
      async embedDocuments(texts) {
        signalEmbedStarted();
        await embedGate;
        return texts.map((_, idx) => makeDeterministicVector(idx));
      },
    };

    const storage = createLocalStorageBackend(storageRoot);
    const worker = buildWorker(slowProvider, { heartbeatIntervalMs: 60_000 });
    const app = createApp({
      prisma,
      env: makeTestEnv(storageRoot),
      storage,
      rateLimit: { enabled: false },
      onDocumentQueued: () => worker.notifyNewJob(),
    });

    const user = await registerUser(app, 'delete-race@example.com');
    const pdf = buildValidPdfBuffer([['Document being deleted while worker is mid-embedding.']]);
    const upload = await request(app)
      .post('/documents')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', user.cookie)
      .attach('file', pdf, { filename: 'race.pdf', contentType: 'application/pdf' });
    const docId = upload.body.document.id as string;

    await embedStarted;

    // Delete concurrently while worker holds an active job
    const delRes = await request(app)
      .delete(`/documents/${docId}`)
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', user.cookie);
    expect(delRes.status).toBe(200);

    // Release worker so it attempts promotion after deletion committed
    releaseEmbed();
    await worker.waitForIdle();
    await worker.stop();

    expect(await prisma.document.findUnique({ where: { id: docId } })).toBeNull();
    expect(await prisma.documentChunk.count()).toBe(0);
  });

  it('leaves zero partial chunks when atomic promotion fails, and enforces document isolation on promotion', async () => {
    const storage = createLocalStorageBackend(storageRoot);
    const app = createApp({
      prisma,
      env: makeTestEnv(storageRoot),
      storage,
      rateLimit: { enabled: false },
    });

    const user = await registerUser(app, 'atomic-fail@example.com');
    const pdfA = buildValidPdfBuffer([['Doc A content for atomic rollback check.']]);
    const pdfB = buildValidPdfBuffer([['Doc B content for isolation check.']]);

    const upA = await request(app)
      .post('/documents')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', user.cookie)
      .attach('file', pdfA, { filename: 'a.pdf', contentType: 'application/pdf' });
    const upB = await request(app)
      .post('/documents')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', user.cookie)
      .attach('file', pdfB, { filename: 'b.pdf', contentType: 'application/pdf' });

    const docAId = upA.body.document.id as string;
    const verAId = upA.body.version.id as string;
    const docBId = upB.body.document.id as string;

    // Cross-document promotion (docBId + verAId) is rejected
    const [claimedA] = await claimNextIngestionJobs(prisma, {
      limit: 1,
      leaseMs: 10_000,
      maxAttempts: 3,
    });
    expect(claimedA!.id).toBe(verAId);

    await expect(
      promoteDocumentVersionAtomically(prisma, {
        documentId: docBId,
        documentVersionId: verAId,
        leaseOwner: claimedA!.leaseOwner,
        pageCount: 1,
        chunks: [
          {
            chunkIndex: 0,
            content: 'Mismatched doc promotion',
            pageStart: 1,
            pageEnd: 1,
            metadata: { hasTable: false, charLength: 24, sourcePages: [1] },
            embedding: makeDeterministicVector(0),
          },
        ],
        expectedDimensions: 768,
      }),
    ).rejects.toBeInstanceOf(LeaseOrDocumentLostError);

    // Bad-vector promotion failure leaves 0 partial chunks and activeVersionId null
    await prisma.documentVersion.update({
      where: { id: verAId },
      data: {
        processingStatus: 'PENDING',
        attemptCount: 0,
        leaseOwner: null,
        leaseExpiresAt: null,
      },
    });

    const badDimProvider: EmbeddingProvider = {
      model: 'gemini-embedding-001',
      dimensions: 768,
      embedDocuments: async () => [[1, 2, 3]],
    };
    const worker = buildWorker(badDimProvider, { maxAttempts: 3 });
    await worker.drainOnce();
    await worker.waitForIdle();
    await worker.stop();

    const docA = await prisma.document.findUniqueOrThrow({ where: { id: docAId } });
    const verA = await prisma.documentVersion.findUniqueOrThrow({ where: { id: verAId } });
    expect(docA.activeVersionId).toBeNull();
    expect(verA.processingStatus).toBe('FAILED');
    expect(await prisma.documentChunk.count({ where: { documentVersionId: verAId } })).toBe(0);
  });

  it('gracefully waits for active ingestion jobs to finish before disconnecting DB on shutdown', async () => {
    let signalEmbedStarted!: () => void;
    const embedStarted = new Promise<void>((resolve) => {
      signalEmbedStarted = resolve;
    });
    let releaseEmbed!: () => void;
    const embedGate = new Promise<void>((resolve) => {
      releaseEmbed = resolve;
    });

    const gatedProvider: EmbeddingProvider = {
      model: 'gemini-embedding-001',
      dimensions: 768,
      async embedDocuments(texts) {
        signalEmbedStarted();
        await embedGate;
        return texts.map((_, idx) => makeDeterministicVector(idx));
      },
    };

    const storage = createLocalStorageBackend(storageRoot);
    const worker = buildWorker(gatedProvider);
    const app = createApp({
      prisma,
      env: makeTestEnv(storageRoot),
      storage,
      rateLimit: { enabled: false },
      onDocumentQueued: () => worker.notifyNewJob(),
    });

    const events: string[] = [];
    const lifecycle = createServerLifecycle({
      server: {
        close: (cb?: (err?: Error) => void) => {
          events.push('server.close');
          cb?.();
          return undefined as never;
        },
      },
      runReconciliation: async () => {
        events.push('reconcile');
        return reconcileStorageAndDeletions(prisma, storageRoot, storage);
      },
      disconnectDb: async () => {
        events.push('db.disconnect');
      },
      startWorker: () => worker.start(),
      stopWorker: async () => {
        await worker.stop();
        events.push('worker.stopped');
      },
    });

    lifecycle.start();

    const user = await registerUser(app, 'shutdown-wait@example.com');
    const pdf = buildValidPdfBuffer([['Active job that finishes cleanly during SIGTERM shutdown.']]);
    const upload = await request(app)
      .post('/documents')
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', user.cookie)
      .attach('file', pdf, { filename: 'shutdown.pdf', contentType: 'application/pdf' });
    const docId = upload.body.document.id as string;
    const versionId = upload.body.version.id as string;

    await embedStarted;

    const shutdownPromise = lifecycle.shutdown('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(events).not.toContain('db.disconnect');
    expect(events).not.toContain('worker.stopped');

    releaseEmbed();
    await shutdownPromise;

    expect(events).toContain('worker.stopped');
    expect(events.indexOf('worker.stopped')).toBeLessThan(events.indexOf('db.disconnect'));

    const doc = await prisma.document.findUniqueOrThrow({ where: { id: docId } });
    expect(doc.activeVersionId).toBe(versionId);
    const ver = await prisma.documentVersion.findUniqueOrThrow({ where: { id: versionId } });
    expect(ver.processingStatus).toBe('READY');
  });
});
