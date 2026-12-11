import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import { createPrismaClient } from '../src/db/prisma.js';
import { createIngestionWorker } from '../src/services/ingestion/ingestion-worker.service.js';
import type { EmbeddingProvider } from '../src/services/ingestion/embedding.service.js';
import { reconcileStorageAndDeletions } from '../src/services/reconciliation.service.js';
import {
  createLocalStorageBackend,
  ensureStorageDirectories,
  resolveStoragePath,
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

function makeTestEnv(storageRoot: string) {
  return parseEnv({
    ...process.env,
    NODE_ENV: 'test',
    DATABASE_URL: testDatabaseUrl,
    TEST_DATABASE_URL: testDatabaseUrl,
    SESSION_TOKEN_SECRET: process.env.SESSION_TOKEN_SECRET || randomBytes(32).toString('hex'),
    WEB_ORIGIN: 'http://localhost:3000',
    STORAGE_ROOT: storageRoot,
  });
}

function makeDeterministicEmbeddingProvider(): EmbeddingProvider {
  return {
    model: 'gemini-embedding-001',
    dimensions: 768,
    async embedDocuments(texts) {
      return texts.map(() => {
        const vec = new Array<number>(768).fill(0);
        vec[0] = 1;
        return vec;
      });
    },
  };
}

function makeSimplePdfBuffer(text = 'Render persistent disk survival check'): Buffer {
  const escaped = text.replace(/[()\\]/g, '\\$&');
  const contentStream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET\n`;
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(contentStream, 'utf8')} >>\nstream\n${contentStream}endstream\nendobj\n`,
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }

  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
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

describe('Phase 6.3: Persistent Disk Mount Initialization & Restart Survival', () => {
  let baseTempDir: string;

  beforeAll(async () => {
    await prisma.$connect();
  });

  beforeEach(async () => {
    await resetTestDatabase();
    baseTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'docuchat-persist-'));
  });

  afterAll(async () => {
    await resetTestDatabase();
    await prisma.$disconnect();
  });

  it('preserves absolute STORAGE_ROOT mount path and rejects inaccessible file-backed mount paths', async () => {
    const absMountPath = path.join(baseTempDir, 'var', 'data', 'docuchat-storage');
    const configuredEnv = makeTestEnv(absMountPath);
    expect(configuredEnv.STORAGE_ROOT).toBe(path.resolve(absMountPath));

    // Initializes missing mount + _tmp safely and repeats idempotently on pre-existing mount.
    await ensureStorageDirectories(absMountPath);
    await ensureStorageDirectories(absMountPath);
    await expect(fs.access(path.join(absMountPath, '_tmp'))).resolves.toBeUndefined();

    // If mount path is blocked (e.g., regular file where directory expected), fails loudly.
    const blockedPath = path.join(baseTempDir, 'not-a-directory');
    await fs.writeFile(blockedPath, 'blocked');
    await expect(ensureStorageDirectories(blockedPath)).rejects.toThrow();

    await fs.rm(baseTempDir, { recursive: true, force: true });
  });

  it('survives simulated server restart with existing READY PDFs, preserves downloads, and ignores ext4 mount metadata directories', async () => {
    const mountRoot = path.join(baseTempDir, 'mount');
    await ensureStorageDirectories(mountRoot);

    const pdfBytes = makeSimplePdfBuffer('Persistent disk check across restart');
    const env = makeTestEnv(mountRoot);
    const storage1 = createLocalStorageBackend(mountRoot);
    const app1 = createApp({ prisma, env, storage: storage1, rateLimit: { enabled: false } });
    const worker1 = createIngestionWorker({
      prisma,
      storage: storage1,
      embeddingProvider: makeDeterministicEmbeddingProvider(),
      maxUploadBytes: env.MAX_UPLOAD_BYTES,
      maxPages: env.INGEST_MAX_PAGES,
      maxChunks: env.INGEST_MAX_CHUNKS,
      maxExtractedChars: env.INGEST_MAX_EXTRACTED_CHARS,
      jobTimeoutMs: env.INGEST_JOB_TIMEOUT_MS,
      concurrency: 1,
      leaseMs: 30_000,
      heartbeatIntervalMs: 5_000,
      pollIntervalMs: 250,
      maxAttempts: 3,
    });

    const regRes = await request(app1)
      .post('/auth/register')
      .set('Origin', 'http://localhost:3000')
      .send({ email: 'persist-restart@example.com', password: 'StrongPassword123!' })
      .expect(201);
    const cookie = (regRes.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

    const uploadRes = await request(app1)
      .post('/documents')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:3000')
      .attach('file', pdfBytes, { filename: 'persisted.pdf', contentType: 'application/pdf' })
      .expect(201);

    const docId = uploadRes.body.document.id as string;
    const versionId = uploadRes.body.version.id as string;

    await worker1.drainOnce();
    await worker1.stop();

    const verAfterIngest = await prisma.documentVersion.findUniqueOrThrow({
      where: { id: versionId },
    });
    expect(verAfterIngest.processingStatus).toBe('READY');

    // Simulate Linux ext4 persistent disk system directories (lost+found / dotfile) alongside aged file.
    await fs.mkdir(path.join(mountRoot, 'lost+found'), { recursive: true });
    await fs.mkdir(path.join(mountRoot, '.snapshot'), { recursive: true });
    const physicalPath = resolveStoragePath(mountRoot, verAfterIngest.storageKey);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(physicalPath, twoHoursAgo, twoHoursAgo);

    // Simulated restart: fresh storage backend, fresh app instance, startup reconciliation pass.
    const storage2 = createLocalStorageBackend(mountRoot);
    const app2 = createApp({ prisma, env, storage: storage2, rateLimit: { enabled: false } });
    const report = await reconcileStorageAndDeletions(prisma, mountRoot, storage2);
    expect(report).toEqual({
      retriedDocuments: 0,
      finalizedDocuments: 0,
      cleanedTempFiles: 0,
      cleanedPartFiles: 0,
      cleanedOrphanFiles: 0,
    });

    const dlRes = await request(app2)
      .get(`/documents/${docId}/versions/${versionId}/file`)
      .set('Cookie', cookie)
      .expect(200);
    expect(Buffer.from(dlRes.body)).toEqual(pdfBytes);

    const readBytes = await storage2.readStorageKeyBytes!(verAfterIngest.storageKey);
    expect(Buffer.from(readBytes)).toEqual(pdfBytes);

    await fs.rm(baseTempDir, { recursive: true, force: true });
  });
});
