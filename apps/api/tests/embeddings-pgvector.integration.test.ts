import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../src/config/env.js';
import { createPrismaClient } from '../src/db/prisma.js';
import {
  persistDocumentVersionChunks,
  type PersistableDocumentChunk,
} from '../src/services/ingestion/chunk-persistence.service.js';
import {
  EmbeddingError,
  GeminiEmbeddingProvider,
  validateAndNormalizeVector,
  type GeminiClientLike,
} from '../src/services/ingestion/embedding.service.js';

const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ??
  'postgresql://docuchat:docuchat_dev_only@localhost:5432/docuchat_test?schema=public';

if (!/docuchat_test\b/.test(testDatabaseUrl)) {
  throw new Error(
    `Refusing to run destructive test cleanup against non-test database: ${testDatabaseUrl}`,
  );
}

const prisma = createPrismaClient(testDatabaseUrl);

function makeVector768(fillFn: (index: number) => number): number[] {
  return Array.from({ length: 768 }, (_, i) => fillFn(i));
}

function makeBasisVector768(hotIndex: number, scale = 1): number[] {
  return makeVector768((i) => (i === hotIndex ? scale : 0));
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

describe('Phase 3B.2: Gemini Embedding Provider & Transactional pgvector Chunk Persistence', () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  beforeEach(async () => {
    await resetTestDatabase();
  });

  afterAll(async () => {
    await resetTestDatabase();
    await prisma.$disconnect();
  });

  async function seedUserDocAndVersions(versionCount = 1) {
    const user = await prisma.user.create({
      data: {
        email: `embed-${randomUUID()}@example.com`,
        passwordHash: 'not-used-in-embedding-tests',
      },
    });

    const document = await prisma.document.create({
      data: {
        userId: user.id,
        title: 'Test Document',
        originalFilename: 'test.pdf',
        mimeType: 'application/pdf',
        fileSize: 1024,
        status: 'ACTIVE',
      },
    });

    const versions = [];
    for (let v = 1; v <= versionCount; v += 1) {
      const version = await prisma.documentVersion.create({
        data: {
          documentId: document.id,
          versionNumber: v,
          originalFilename: `v${v}.pdf`,
          mimeType: 'application/pdf',
          fileSize: 1024,
          storageKey: `${user.id}/${document.id}/v${v}-${randomUUID()}.pdf`,
          contentHash: randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, ''),
          processingStatus: 'PROCESSING',
        },
      });
      versions.push(version);
    }

    return { user, document, versions };
  }

  it('validates bounded embedding configuration defaults and limits', () => {
    const parsed = parseEnv({
      NODE_ENV: 'test',
      DATABASE_URL: testDatabaseUrl,
      SESSION_TOKEN_SECRET: 'a'.repeat(32),
    });

    expect(parsed.GEMINI_EMBEDDING_MODEL).toBe('gemini-embedding-001');
    expect(parsed.GEMINI_EMBEDDING_DIMENSIONS).toBe(768);
    expect(parsed.GEMINI_EMBEDDING_BATCH_SIZE).toBe(50);
    expect(parsed.GEMINI_REQUEST_TIMEOUT_MS).toBe(30_000);

    expect(() =>
      parseEnv({
        NODE_ENV: 'test',
        DATABASE_URL: testDatabaseUrl,
        SESSION_TOKEN_SECRET: 'a'.repeat(32),
        GEMINI_EMBEDDING_BATCH_SIZE: '500',
      }),
    ).toThrow(/Invalid environment configuration/);
  });

  it('calls mocked Gemini SDK with gemini-embedding-001, 768 dims, RETRIEVAL_DOCUMENT, and bounded batches', async () => {
    const embedContentMock = vi.fn(
      async (params: {
        model: string;
        contents: string[];
        config?: { taskType?: string; outputDimensionality?: number };
      }) => ({
        embeddings: params.contents.map((_, idx) => ({
          values: makeVector768((dim) => (dim === idx ? 3 : dim === idx + 10 ? 4 : 0)),
        })),
      }),
    );

    const provider = new GeminiEmbeddingProvider({
      model: 'gemini-embedding-001',
      dimensions: 768,
      batchSize: 2,
      requestTimeoutMs: 5_000,
      clientFactory: () => ({ models: { embedContent: embedContentMock } }) as GeminiClientLike,
    });

    const inputs = ['chunk 0', 'chunk 1', 'chunk 2', 'chunk 3', 'chunk 4'];
    const vectors = await provider.embedDocuments(inputs);

    expect(embedContentMock).toHaveBeenCalledTimes(3);
    expect(embedContentMock.mock.calls[0]![0]).toMatchObject({
      model: 'gemini-embedding-001',
      contents: ['chunk 0', 'chunk 1'],
      config: {
        taskType: 'RETRIEVAL_DOCUMENT',
        outputDimensionality: 768,
      },
    });
    expect(embedContentMock.mock.calls[1]![0].contents).toEqual(['chunk 2', 'chunk 3']);
    expect(embedContentMock.mock.calls[2]![0].contents).toEqual(['chunk 4']);

    expect(vectors).toHaveLength(5);
    for (const vec of vectors) {
      expect(vec).toHaveLength(768);
      const norm = Math.sqrt(vec.reduce((acc, v) => acc + v * v, 0));
      expect(norm).toBeCloseTo(1, 6);
    }
  });

  it('rejects wrong dimensions, non-finite values, mismatched batch response counts, and zero-norm vectors', async () => {
    expect(() => validateAndNormalizeVector(new Array(767).fill(1), 768)).toThrowError(
      EmbeddingError,
    );
    expect(() => validateAndNormalizeVector(new Array(767).fill(1), 768)).toThrow(
      /Expected 768-dimensional embedding vector/,
    );

    const nanVec = makeBasisVector768(0);
    nanVec[5] = Number.NaN;
    expect(() => validateAndNormalizeVector(nanVec, 768)).toThrow(/non-finite numeric values/);

    const zeroVec = new Array(768).fill(0);
    try {
      validateAndNormalizeVector(zeroVec, 768);
      throw new Error('Expected zero-norm validation failure');
    } catch (err) {
      expect(err).toMatchObject({
        name: 'EmbeddingError',
        code: 'EMBEDDING_ZERO_NORM',
        retryable: false,
      });
    }

    const mismatchedProvider = new GeminiEmbeddingProvider({
      dimensions: 768,
      batchSize: 5,
      clientFactory: () => ({
        models: {
          embedContent: vi.fn().mockResolvedValue({
            embeddings: [{ values: makeBasisVector768(0) }],
          }),
        },
      }),
    });

    await expect(mismatchedProvider.embedDocuments(['a', 'b'])).rejects.toMatchObject({
      code: 'EMBEDDING_INVALID_RESPONSE',
      retryable: false,
    });
  });

  it('classifies retryable (429/5xx/network/timeout) vs permanent (missing key/401/403/400/abort) errors accurately', async () => {
    // Missing GEMINI_API_KEY (permanent)
    const missingKeyProvider = new GeminiEmbeddingProvider({
      clientFactory: () => {
        throw new Error('GEMINI_API_KEY is not configured. Add it to the server .env file.');
      },
    });
    await expect(missingKeyProvider.embedDocuments(['hello'])).rejects.toMatchObject({
      code: 'EMBEDDING_MISSING_API_KEY',
      retryable: false,
    });

    // 401 Auth failed (permanent)
    const authFailProvider = new GeminiEmbeddingProvider({
      clientFactory: () => ({
        models: {
          embedContent: vi.fn().mockRejectedValue(Object.assign(new Error('API key not valid'), { status: 401 })),
        },
      }),
    });
    await expect(authFailProvider.embedDocuments(['hello'])).rejects.toMatchObject({
      code: 'EMBEDDING_AUTH_FAILED',
      retryable: false,
    });

    // 400 Invalid config (permanent)
    const badConfigProvider = new GeminiEmbeddingProvider({
      clientFactory: () => ({
        models: {
          embedContent: vi.fn().mockRejectedValue(Object.assign(new Error('INVALID_ARGUMENT'), { status: 400 })),
        },
      }),
    });
    await expect(badConfigProvider.embedDocuments(['hello'])).rejects.toMatchObject({
      code: 'EMBEDDING_INVALID_CONFIG',
      retryable: false,
    });

    // 429 Rate limit (retryable)
    const rateLimitProvider = new GeminiEmbeddingProvider({
      clientFactory: () => ({
        models: {
          embedContent: vi.fn().mockRejectedValue(Object.assign(new Error('RESOURCE_EXHAUSTED'), { status: 429 })),
        },
      }),
    });
    await expect(rateLimitProvider.embedDocuments(['hello'])).rejects.toMatchObject({
      code: 'EMBEDDING_RATE_LIMITED',
      retryable: true,
    });

    // 503 Server failure (retryable)
    const serverErrorProvider = new GeminiEmbeddingProvider({
      clientFactory: () => ({
        models: {
          embedContent: vi.fn().mockRejectedValue(Object.assign(new Error('Service unavailable'), { status: 503 })),
        },
      }),
    });
    await expect(serverErrorProvider.embedDocuments(['hello'])).rejects.toMatchObject({
      code: 'EMBEDDING_TRANSIENT_FAILURE',
      retryable: true,
    });

    // Network ECONNRESET via nested cause (retryable)
    const netErrorProvider = new GeminiEmbeddingProvider({
      clientFactory: () => ({
        models: {
          embedContent: vi.fn().mockRejectedValue(
            Object.assign(new TypeError('fetch failed'), {
              cause: Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }),
            }),
          ),
        },
      }),
    });
    await expect(netErrorProvider.embedDocuments(['hello'])).rejects.toMatchObject({
      code: 'EMBEDDING_TRANSIENT_FAILURE',
      retryable: true,
    });

    // Request timeout (retryable)
    const timeoutProvider = new GeminiEmbeddingProvider({
      requestTimeoutMs: 50,
      clientFactory: () => ({
        models: {
          embedContent: vi.fn().mockImplementation(() => new Promise(() => undefined)),
        },
      }),
    });
    await expect(timeoutProvider.embedDocuments(['hello'])).rejects.toMatchObject({
      code: 'EMBEDDING_TIMEOUT',
      retryable: true,
    });

    // External abort signal (permanent abort)
    const abortController = new AbortController();
    abortController.abort();
    await expect(
      timeoutProvider.embedDocuments(['hello'], { signal: abortController.signal }),
    ).rejects.toMatchObject({
      code: 'EMBEDDING_ABORTED',
      retryable: false,
    });
  });

  it('persists chunks with 768-d pgvector embeddings and supports cosine similarity queries', async () => {
    const { document, versions } = await seedUserDocAndVersions(1);
    const version = versions[0]!;

    const chunks: PersistableDocumentChunk[] = [
      {
        chunkIndex: 0,
        content: 'Quarterly revenue grew by 24 percent across enterprise accounts.',
        pageStart: 1,
        pageEnd: 1,
        metadata: { hasTable: false, charLength: 64, sourcePages: [1] },
        embedding: makeBasisVector768(0, 5), // normalizes to [1, 0, 0, ...]
      },
      {
        chunkIndex: 1,
        content: '| Region | Growth |\n| EMEA | 18% |',
        pageStart: 2,
        pageEnd: 3,
        metadata: { hasTable: true, charLength: 34, sourcePages: [2, 3] },
        embedding: makeBasisVector768(1, 2), // normalizes to [0, 1, 0, ...]
      },
    ];

    const res = await persistDocumentVersionChunks(prisma, {
      documentId: document.id,
      documentVersionId: version.id,
      chunks,
    });
    expect(res.insertedCount).toBe(2);

    const storedRows = await prisma.$queryRaw<
      Array<{
        chunk_index: number;
        page_start: number;
        page_end: number;
        dims: number;
        similarity: number;
      }>
    >`
      SELECT
        chunk_index,
        page_start,
        page_end,
        vector_dims(embedding)::int AS dims,
        (1 - (embedding <=> ${`[${makeBasisVector768(0).join(',')}]`}::vector))::float AS similarity
      FROM document_chunks
      WHERE document_version_id = ${version.id}::uuid
      ORDER BY embedding <=> ${`[${makeBasisVector768(0).join(',')}]`}::vector ASC
    `;

    expect(storedRows).toHaveLength(2);
    expect(storedRows[0]).toMatchObject({
      chunk_index: 0,
      page_start: 1,
      page_end: 1,
      dims: 768,
    });
    expect(storedRows[0]!.similarity).toBeCloseTo(1, 5);
    expect(storedRows[1]!.chunk_index).toBe(1);
    expect(storedRows[1]!.similarity).toBeCloseTo(0, 5);
  });

  it('rolls back entire transaction with zero partial chunks when mid-batch insertion fails', async () => {
    const { document, versions } = await seedUserDocAndVersions(1);
    const version = versions[0]!;

    // Seed an existing chunk first to verify a failed replacement also preserves prior committed state
    await persistDocumentVersionChunks(prisma, {
      documentId: document.id,
      documentVersionId: version.id,
      chunks: [
        {
          chunkIndex: 0,
          content: 'Previously committed intact chunk.',
          pageStart: 1,
          pageEnd: 1,
          metadata: { hasTable: false, charLength: 34, sourcePages: [1] },
          embedding: makeBasisVector768(0),
        },
      ],
    });

    // Batch 1 (chunk 0) inserts valid SQL row; Batch 2 (chunk 1) fails in PostgreSQL on ::uuid cast
    await expect(
      persistDocumentVersionChunks(prisma, {
        documentId: document.id,
        documentVersionId: version.id,
        insertBatchSize: 1,
        chunks: [
          {
            chunkIndex: 0,
            content: 'Replacement batch 1 should roll back.',
            pageStart: 1,
            pageEnd: 1,
            metadata: { hasTable: false, charLength: 37, sourcePages: [1] },
            embedding: makeBasisVector768(2),
          },
          {
            id: 'not-a-valid-uuid',
            chunkIndex: 1,
            content: 'Replacement batch 2 triggers SQL error.',
            pageStart: 2,
            pageEnd: 2,
            metadata: { hasTable: false, charLength: 39, sourcePages: [2] },
            embedding: makeBasisVector768(3),
          },
        ],
      }),
    ).rejects.toThrow();

    const rowsAfterRollback = await prisma.documentChunk.findMany({
      where: { documentVersionId: version.id },
    });
    expect(rowsAfterRollback).toHaveLength(1);
    expect(rowsAfterRollback[0]!.content).toBe('Previously committed intact chunk.');
  });

  it('isolates chunk persistence strictly by parent document and document version', async () => {
    const docA = await seedUserDocAndVersions(2);
    const docB = await seedUserDocAndVersions(1);

    await persistDocumentVersionChunks(prisma, {
      documentId: docA.document.id,
      documentVersionId: docA.versions[0]!.id,
      chunks: [
        {
          chunkIndex: 0,
          content: 'Doc A version 1 content.',
          pageStart: 1,
          pageEnd: 1,
          metadata: { hasTable: false, charLength: 24, sourcePages: [1] },
          embedding: makeBasisVector768(0),
        },
      ],
    });

    await persistDocumentVersionChunks(prisma, {
      documentId: docA.document.id,
      documentVersionId: docA.versions[1]!.id,
      chunks: [
        {
          chunkIndex: 0,
          content: 'Doc A version 2 content.',
          pageStart: 1,
          pageEnd: 1,
          metadata: { hasTable: false, charLength: 24, sourcePages: [1] },
          embedding: makeBasisVector768(1),
        },
      ],
    });

    // Doc A v1 remains untouched when v2 is persisted
    const v1Chunks = await prisma.documentChunk.findMany({
      where: { documentVersionId: docA.versions[0]!.id },
    });
    expect(v1Chunks).toHaveLength(1);
    expect(v1Chunks[0]!.content).toBe('Doc A version 1 content.');

    // Cross-document mismatch (Doc A id + Doc B version id) is rejected
    await expect(
      persistDocumentVersionChunks(prisma, {
        documentId: docA.document.id,
        documentVersionId: docB.versions[0]!.id,
        chunks: [
          {
            chunkIndex: 0,
            content: 'Cross-document mismatch attempt.',
            pageStart: 1,
            pageEnd: 1,
            metadata: { hasTable: false, charLength: 32, sourcePages: [1] },
            embedding: makeBasisVector768(4),
          },
        ],
      }),
    ).rejects.toThrow(/missing or no longer active/i);

    const docBChunks = await prisma.documentChunk.findMany({
      where: { documentVersionId: docB.versions[0]!.id },
    });
    expect(docBChunks).toHaveLength(0);

    // Tombstoned / deleted document cannot receive chunks
    await prisma.document.update({
      where: { id: docB.document.id },
      data: { status: 'DELETED', deletedAt: new Date() },
    });

    await expect(
      persistDocumentVersionChunks(prisma, {
        documentId: docB.document.id,
        documentVersionId: docB.versions[0]!.id,
        chunks: [
          {
            chunkIndex: 0,
            content: 'Deleted document chunk attempt.',
            pageStart: 1,
            pageEnd: 1,
            metadata: { hasTable: false, charLength: 31, sourcePages: [1] },
            embedding: makeBasisVector768(5),
          },
        ],
      }),
    ).rejects.toThrow(/missing or no longer active/i);
  });
});
