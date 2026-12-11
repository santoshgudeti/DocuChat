import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../src/config/env.js';
import { createPrismaClient } from '../src/db/prisma.js';
import { persistDocumentVersionChunks } from '../src/services/ingestion/chunk-persistence.service.js';
import {
  EmbeddingError,
  GeminiEmbeddingProvider,
  type QueryEmbeddingProvider,
} from '../src/services/ingestion/embedding.service.js';
import { retrieveRelevantChunks } from '../src/services/rag/retrieval.service.js';
import { AppError } from '../src/utils/errors.js';

const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ??
  'postgresql://docuchat:docuchat_dev_only@localhost:5432/docuchat_test?schema=public';

if (!/docuchat_test\b/.test(testDatabaseUrl)) {
  throw new Error(
    `Refusing to run destructive test cleanup against non-test database: ${testDatabaseUrl}`,
  );
}

const prisma = createPrismaClient(testDatabaseUrl);

function makeAngleVector768(cosWeight: number, orthoWeight: number): number[] {
  const vec = new Array<number>(768).fill(0);
  vec[0] = cosWeight;
  vec[1] = orthoWeight;
  const norm = Math.sqrt(vec[0]! * vec[0]! + vec[1]! * vec[1]!);
  vec[0] = vec[0]! / norm;
  vec[1] = vec[1]! / norm;
  return vec;
}

function makeFixedQueryProvider(vector: number[]): QueryEmbeddingProvider {
  return {
    model: 'gemini-embedding-001',
    dimensions: 768,
    async embedDocuments(texts) {
      return texts.map(() => vector);
    },
    async embedQuery() {
      return vector;
    },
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

describe('Phase 3C.1: Retrieval Engine (RETRIEVAL_QUERY + Active-Version pgvector Search)', () => {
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

  async function seedUser(emailPrefix: string) {
    return prisma.user.create({
      data: {
        email: `${emailPrefix}-${randomUUID()}@example.com`,
        passwordHash: 'not-used-in-retrieval-tests',
      },
    });
  }

  async function seedDocWithVersion(params: {
    userId: string;
    title: string;
    status?: 'ACTIVE' | 'ARCHIVED' | 'DELETED';
    deletedAt?: Date | null;
    versionNumber?: number;
    processingStatus?: 'PENDING' | 'PROCESSING' | 'READY' | 'FAILED';
    setActive?: boolean;
    chunks?: Array<{
      chunkIndex: number;
      content: string;
      pageStart: number;
      pageEnd: number;
      embedding: number[];
    }>;
  }) {
    const doc = await prisma.document.create({
      data: {
        userId: params.userId,
        title: params.title,
        originalFilename: `${params.title.toLowerCase().replace(/\s+/g, '-')}.pdf`,
        mimeType: 'application/pdf',
        fileSize: 2048,
        status: 'ACTIVE',
        deletedAt: null,
      },
    });

    const version = await prisma.documentVersion.create({
      data: {
        documentId: doc.id,
        versionNumber: params.versionNumber ?? 1,
        originalFilename: doc.originalFilename,
        mimeType: 'application/pdf',
        fileSize: 2048,
        storageKey: `${params.userId}/${doc.id}/v1-${randomUUID()}.pdf`,
        contentHash: randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, ''),
        processingStatus: params.processingStatus ?? 'READY',
      },
    });

    if (params.setActive ?? true) {
      await prisma.document.update({
        where: { id: doc.id },
        data: { activeVersionId: version.id },
      });
    }

    if (params.chunks && params.chunks.length > 0) {
      await persistDocumentVersionChunks(prisma, {
        documentId: doc.id,
        documentVersionId: version.id,
        chunks: params.chunks.map((c) => ({
          ...c,
          metadata: {
            hasTable: false,
            charLength: c.content.length,
            sourcePages: [c.pageStart],
          },
        })),
      });
    }

    if ((params.status && params.status !== 'ACTIVE') || params.deletedAt) {
      await prisma.document.update({
        where: { id: doc.id },
        data: {
          status: params.status ?? 'ACTIVE',
          deletedAt: params.deletedAt ?? null,
        },
      });
    }

    return { doc, version };
  }

  it('validates bounded RAG retrieval settings and supports Gemini RETRIEVAL_QUERY embeddings', async () => {
    const defaults = parseEnv({
      NODE_ENV: 'test',
      DATABASE_URL: testDatabaseUrl,
      SESSION_TOKEN_SECRET: 'a'.repeat(32),
    });
    expect(defaults.RAG_TOP_K).toBe(6);
    expect(defaults.RAG_MIN_SIMILARITY).toBe(0.35);
    expect(defaults.RAG_MAX_CONTEXT_CHARS).toBe(12_000);

    expect(() =>
      parseEnv({
        NODE_ENV: 'test',
        DATABASE_URL: testDatabaseUrl,
        SESSION_TOKEN_SECRET: 'a'.repeat(32),
        RAG_MIN_SIMILARITY: '1.5',
      }),
    ).toThrow(/Invalid environment configuration/);

    const embedContentMock = vi.fn().mockResolvedValue({
      embeddings: [{ values: makeAngleVector768(3, 4) }],
    });
    const provider = new GeminiEmbeddingProvider({
      model: 'gemini-embedding-001',
      dimensions: 768,
      clientFactory: () => ({ models: { embedContent: embedContentMock } }),
    });

    const queryVec = await provider.embedQuery('  What was Q1 revenue?  ');
    expect(embedContentMock).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'gemini-embedding-001',
        contents: ['What was Q1 revenue?'],
        config: expect.objectContaining({
          taskType: 'RETRIEVAL_QUERY',
          outputDimensionality: 768,
        }),
      }),
    );
    expect(queryVec).toHaveLength(768);
    expect(Math.sqrt(queryVec.reduce((acc, v) => acc + v * v, 0))).toBeCloseTo(1, 6);

    await expect(provider.embedQuery('   ')).rejects.toMatchObject({
      code: 'EMBEDDING_INVALID_CONFIG',
      retryable: false,
    });
  });

  it('enforces strict user isolation so cross-user chunks are never retrieved', async () => {
    const userA = await seedUser('user-a');
    const userB = await seedUser('user-b');
    const queryVec = makeAngleVector768(1, 0);

    const docA = await seedDocWithVersion({
      userId: userA.id,
      title: 'Alice Confidential Memo',
      chunks: [
        {
          chunkIndex: 0,
          content: 'Alice confidential financial target is $5M ARR.',
          pageStart: 1,
          pageEnd: 2,
          embedding: makeAngleVector768(0.9, 0.43),
        },
      ],
    });

    await seedDocWithVersion({
      userId: userB.id,
      title: 'Bob Secret Plan',
      chunks: [
        {
          chunkIndex: 0,
          content: 'Bob secret acquisition budget is $99M.',
          pageStart: 1,
          pageEnd: 1,
          embedding: makeAngleVector768(1, 0), // exact 1.0 match, owned by User B
        },
      ],
    });

    const result = await retrieveRelevantChunks(
      {
        prisma,
        embeddingProvider: makeFixedQueryProvider(queryVec),
      },
      {
        userId: userA.id,
        query: 'What is the financial budget?',
      },
    );

    expect(result.insufficientEvidence).toBe(false);
    expect(result.sources).toHaveLength(1);
    expect(result.sources[0]).toMatchObject({
      documentId: docA.doc.id,
      documentVersionId: docA.version.id,
      documentTitle: 'Alice Confidential Memo',
      pageStart: 1,
      pageEnd: 2,
      rank: 1,
    });
    expect(result.sources[0]!.content).toContain('Alice confidential');
  });

  it('retrieves only READY active versions and excludes superseded, pending, failed, archived, or deleted documents', async () => {
    const user = await seedUser('versions');
    const queryVec = makeAngleVector768(1, 0);

    // 1. Document with superseded v1 + active READY v2 + in-flight PENDING v3
    const multiDoc = await prisma.document.create({
      data: {
        userId: user.id,
        title: 'Policy Manual',
        originalFilename: 'policy.pdf',
        mimeType: 'application/pdf',
        fileSize: 2048,
        status: 'ACTIVE',
      },
    });

    const v1 = await prisma.documentVersion.create({
      data: {
        documentId: multiDoc.id,
        versionNumber: 1,
        originalFilename: 'policy-v1.pdf',
        mimeType: 'application/pdf',
        fileSize: 2048,
        storageKey: `${user.id}/${multiDoc.id}/v1-${randomUUID()}.pdf`,
        contentHash: 'a'.repeat(64),
        processingStatus: 'READY',
      },
    });
    const v2 = await prisma.documentVersion.create({
      data: {
        documentId: multiDoc.id,
        versionNumber: 2,
        originalFilename: 'policy-v2.pdf',
        mimeType: 'application/pdf',
        fileSize: 2048,
        storageKey: `${user.id}/${multiDoc.id}/v2-${randomUUID()}.pdf`,
        contentHash: 'b'.repeat(64),
        processingStatus: 'READY',
      },
    });
    const v3Pending = await prisma.documentVersion.create({
      data: {
        documentId: multiDoc.id,
        versionNumber: 3,
        originalFilename: 'policy-v3.pdf',
        mimeType: 'application/pdf',
        fileSize: 2048,
        storageKey: `${user.id}/${multiDoc.id}/v3-${randomUUID()}.pdf`,
        contentHash: 'c'.repeat(64),
        processingStatus: 'PENDING',
      },
    });

    await prisma.document.update({
      where: { id: multiDoc.id },
      data: { activeVersionId: v2.id },
    });

    await persistDocumentVersionChunks(prisma, {
      documentId: multiDoc.id,
      documentVersionId: v1.id,
      chunks: [
        {
          chunkIndex: 0,
          content: 'Superseded v1 clause must never appear.',
          pageStart: 1,
          pageEnd: 1,
          metadata: { hasTable: false, charLength: 39, sourcePages: [1] },
          embedding: makeAngleVector768(1, 0),
        },
      ],
    });
    await persistDocumentVersionChunks(prisma, {
      documentId: multiDoc.id,
      documentVersionId: v2.id,
      chunks: [
        {
          chunkIndex: 0,
          content: 'Active v2 policy clause is authoritative.',
          pageStart: 4,
          pageEnd: 5,
          metadata: { hasTable: false, charLength: 41, sourcePages: [4, 5] },
          embedding: makeAngleVector768(0.95, 0.31),
        },
      ],
    });
    await persistDocumentVersionChunks(prisma, {
      documentId: multiDoc.id,
      documentVersionId: v3Pending.id,
      chunks: [
        {
          chunkIndex: 0,
          content: 'Unpromoted v3 pending clause must not leak before READY.',
          pageStart: 1,
          pageEnd: 1,
          metadata: { hasTable: false, charLength: 56, sourcePages: [1] },
          embedding: makeAngleVector768(1, 0),
        },
      ],
    });

    // 2. Archived doc & unpromoted pending doc (activeVersionId = null)
    await seedDocWithVersion({
      userId: user.id,
      title: 'Archived Handbook',
      status: 'ARCHIVED',
      chunks: [
        {
          chunkIndex: 0,
          content: 'Archived text should not be retrieved.',
          pageStart: 1,
          pageEnd: 1,
          embedding: makeAngleVector768(1, 0),
        },
      ],
    });

    await seedDocWithVersion({
      userId: user.id,
      title: 'Deleted Handbook',
      status: 'DELETED',
      deletedAt: new Date(),
      chunks: [
        {
          chunkIndex: 0,
          content: 'Deleted text must never be retrieved.',
          pageStart: 1,
          pageEnd: 1,
          embedding: makeAngleVector768(1, 0),
        },
      ],
    });

    await seedDocWithVersion({
      userId: user.id,
      title: 'Failed Initial Doc',
      processingStatus: 'FAILED',
      setActive: false,
      chunks: [
        {
          chunkIndex: 0,
          content: 'Failed unpromoted chunk.',
          pageStart: 1,
          pageEnd: 1,
          embedding: makeAngleVector768(1, 0),
        },
      ],
    });

    const result = await retrieveRelevantChunks(
      {
        prisma,
        embeddingProvider: makeFixedQueryProvider(queryVec),
      },
      {
        userId: user.id,
        query: 'What does the policy say?',
      },
    );

    expect(result.sources).toHaveLength(1);
    expect(result.sources[0]!.documentVersionId).toBe(v2.id);
    expect(result.sources[0]!.content).toContain('Active v2 policy clause');
  });

  it('supports optional documentIds filtering and rejects unowned document IDs with non-leaking 404', async () => {
    const userA = await seedUser('filter-a');
    const userB = await seedUser('filter-b');
    const queryVec = makeAngleVector768(1, 0);

    const doc1 = await seedDocWithVersion({
      userId: userA.id,
      title: 'Doc One',
      chunks: [
        {
          chunkIndex: 0,
          content: 'Doc One relevant facts.',
          pageStart: 1,
          pageEnd: 1,
          embedding: makeAngleVector768(0.8, 0.6),
        },
      ],
    });
    await seedDocWithVersion({
      userId: userA.id,
      title: 'Doc Two',
      chunks: [
        {
          chunkIndex: 0,
          content: 'Doc Two exact match excluded by filter.',
          pageStart: 2,
          pageEnd: 2,
          embedding: makeAngleVector768(1, 0),
        },
      ],
    });
    const docB = await seedDocWithVersion({
      userId: userB.id,
      title: 'User B Doc',
      chunks: [
        {
          chunkIndex: 0,
          content: 'User B private text.',
          pageStart: 1,
          pageEnd: 1,
          embedding: makeAngleVector768(1, 0),
        },
      ],
    });

    const scopedResult = await retrieveRelevantChunks(
      {
        prisma,
        embeddingProvider: makeFixedQueryProvider(queryVec),
      },
      {
        userId: userA.id,
        query: 'Summarize facts',
        documentIds: [doc1.doc.id, doc1.doc.id],
      },
    );
    expect(scopedResult.sources).toHaveLength(1);
    expect(scopedResult.sources[0]!.documentId).toBe(doc1.doc.id);

    // Cross-user document ID and missing UUID both yield identical 404
    const missingId = randomUUID();
    let crossUserErr: unknown;
    let missingErr: unknown;
    try {
      await retrieveRelevantChunks(
        { prisma, embeddingProvider: makeFixedQueryProvider(queryVec) },
        { userId: userA.id, query: 'Probe B', documentIds: [docB.doc.id] },
      );
    } catch (err) {
      crossUserErr = err;
    }
    try {
      await retrieveRelevantChunks(
        { prisma, embeddingProvider: makeFixedQueryProvider(queryVec) },
        { userId: userA.id, query: 'Probe missing', documentIds: [missingId] },
      );
    } catch (err) {
      missingErr = err;
    }

    expect(crossUserErr).toBeInstanceOf(AppError);
    expect(missingErr).toBeInstanceOf(AppError);
    expect((crossUserErr as AppError).statusCode).toBe(404);
    expect((missingErr as AppError).statusCode).toBe(404);
    expect((crossUserErr as AppError).message).toBe((missingErr as AppError).message);

    // Empty explicit documentIds filter returns empty evidence safely
    const emptyFilter = await retrieveRelevantChunks(
      { prisma, embeddingProvider: makeFixedQueryProvider(queryVec) },
      { userId: userA.id, query: 'Anything', documentIds: [] },
    );
    expect(emptyFilter.insufficientEvidence).toBe(true);
    expect(emptyFilter.sources).toEqual([]);
  });

  it('enforces configurable similarity thresholds, topK, maxContextChars, and empty-evidence handling', async () => {
    const user = await seedUser('thresholds');
    const queryVec = makeAngleVector768(1, 0);

    await seedDocWithVersion({
      userId: user.id,
      title: 'Multi-Chunk Benchmark',
      chunks: [
        {
          chunkIndex: 0,
          content: 'A'.repeat(160), // cos ~ 1.0
          pageStart: 1,
          pageEnd: 1,
          embedding: makeAngleVector768(1, 0),
        },
        {
          chunkIndex: 1,
          content: 'B'.repeat(160), // cos ~ 0.8
          pageStart: 2,
          pageEnd: 2,
          embedding: makeAngleVector768(0.8, 0.6),
        },
        {
          chunkIndex: 2,
          content: 'C'.repeat(320), // cos ~ 0.5, truncated in quoteSnippet to <= 280 chars
          pageStart: 3,
          pageEnd: 4,
          embedding: makeAngleVector768(0.5, Math.sqrt(0.75)),
        },
        {
          chunkIndex: 3,
          content: 'D'.repeat(160), // cos = 0.0 (orthogonal)
          pageStart: 5,
          pageEnd: 5,
          embedding: makeAngleVector768(0, 1),
        },
      ],
    });

    // High threshold (0.85) returns only chunk 0
    const strictRes = await retrieveRelevantChunks(
      { prisma, embeddingProvider: makeFixedQueryProvider(queryVec) },
      { userId: user.id, query: 'strict check', minSimilarity: 0.85, topK: 6 },
    );
    expect(strictRes.sources).toHaveLength(1);
    expect(strictRes.sources[0]!.chunkIndex).toBe(0);

    // topK = 2 limits output to top 2 ranked chunks
    const top2Res = await retrieveRelevantChunks(
      { prisma, embeddingProvider: makeFixedQueryProvider(queryVec) },
      { userId: user.id, query: 'top 2 check', minSimilarity: 0.2, topK: 2 },
    );
    expect(top2Res.sources.map((s) => s.chunkIndex)).toEqual([0, 1]);
    expect(top2Res.sources.map((s) => s.rank)).toEqual([1, 2]);
    expect(top2Res.sources[0]!.similarityScore).toBeGreaterThan(
      top2Res.sources[1]!.similarityScore,
    );

    // maxContextChars budget (350) accepts chunks 0 & 1 (320 chars) and stops before chunk 2 (320 chars)
    const budgetedRes = await retrieveRelevantChunks(
      { prisma, embeddingProvider: makeFixedQueryProvider(queryVec) },
      { userId: user.id, query: 'budget check', minSimilarity: 0.2, topK: 6, maxContextChars: 350 },
    );
    expect(budgetedRes.sources).toHaveLength(2);
    expect(budgetedRes.totalContextChars).toBe(320);

    // quoteSnippet capped cleanly at <= 280 chars
    const allMatchRes = await retrieveRelevantChunks(
      { prisma, embeddingProvider: makeFixedQueryProvider(queryVec) },
      { userId: user.id, query: 'snippet check', minSimilarity: 0.2, topK: 6 },
    );
    const longChunkSource = allMatchRes.sources.find((s) => s.chunkIndex === 2)!;
    expect(longChunkSource.quoteSnippet.length).toBeLessThanOrEqual(280);
    expect(longChunkSource.quoteSnippet.endsWith('...')).toBe(true);

    // Empty evidence when threshold excludes all chunks
    const emptyRes = await retrieveRelevantChunks(
      { prisma, embeddingProvider: makeFixedQueryProvider(makeAngleVector768(-1, 0)) },
      { userId: user.id, query: 'orthogonal query', minSimilarity: 0.35 },
    );
    expect(emptyRes.insufficientEvidence).toBe(true);
    expect(emptyRes.sources).toEqual([]);
    expect(emptyRes.totalContextChars).toBe(0);
  });

  it('handles invalid query vectors, embedding provider failures, and database errors safely', async () => {
    const user = await seedUser('errors');

    // Zero-norm vector from bad provider
    const zeroProvider: QueryEmbeddingProvider = {
      model: 'gemini-embedding-001',
      dimensions: 768,
      async embedDocuments() {
        return [];
      },
      async embedQuery() {
        return new Array(768).fill(0);
      },
    };
    await expect(
      retrieveRelevantChunks(
        { prisma, embeddingProvider: zeroProvider },
        { userId: user.id, query: 'test zero vector' },
      ),
    ).rejects.toMatchObject({
      code: 'EMBEDDING_ZERO_NORM',
      retryable: false,
    });

    // Wrong dimensions from provider
    const wrongDimProvider: QueryEmbeddingProvider = {
      model: 'gemini-embedding-001',
      dimensions: 512,
      async embedDocuments() {
        return [];
      },
      async embedQuery() {
        return new Array(512).fill(1);
      },
    };
    await expect(
      retrieveRelevantChunks(
        { prisma, embeddingProvider: wrongDimProvider },
        { userId: user.id, query: 'test dimension mismatch' },
      ),
    ).rejects.toMatchObject({
      code: 'EMBEDDING_INVALID_CONFIG',
      retryable: false,
    });

    // Embedding provider failure propagation (429 retryable)
    const failingProvider: QueryEmbeddingProvider = {
      model: 'gemini-embedding-001',
      dimensions: 768,
      async embedDocuments() {
        return [];
      },
      async embedQuery() {
        throw new EmbeddingError('EMBEDDING_RATE_LIMITED', 'Rate limited.', true);
      },
    };
    await expect(
      retrieveRelevantChunks(
        { prisma, embeddingProvider: failingProvider },
        { userId: user.id, query: 'rate limited query' },
      ),
    ).rejects.toMatchObject({
      code: 'EMBEDDING_RATE_LIMITED',
      retryable: true,
    });

    // Database query failure does not leak SQL internals
    const brokenPrisma = {
      $queryRaw: vi.fn().mockRejectedValue(new Error('SELECT * FROM secret_table syntax error')),
    } as unknown as PrismaClient;

    await expect(
      retrieveRelevantChunks(
        { prisma: brokenPrisma, embeddingProvider: makeFixedQueryProvider(makeAngleVector768(1, 0)) },
        { userId: user.id, query: 'db failure test' },
      ),
    ).rejects.toMatchObject({
      statusCode: 503,
      code: 'RETRIEVAL_UNAVAILABLE',
      message: 'Unable to retrieve document context at this time.',
    });
  });
});
