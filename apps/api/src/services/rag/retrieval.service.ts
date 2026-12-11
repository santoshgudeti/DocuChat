import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { AppError, badRequest, notFound } from '../../utils/errors.js';
import {
  VECTOR_DIMENSIONS,
  formatPgVectorLiteral,
} from '../ingestion/chunk-persistence.service.js';
import {
  EmbeddingError,
  type QueryEmbeddingProvider,
} from '../ingestion/embedding.service.js';

export const DEFAULT_RAG_TOP_K = 6;
// Initial configurable similarity cutoff; not a universal semantic relevance boundary.
export const DEFAULT_RAG_MIN_SIMILARITY = 0.35;
export const DEFAULT_RAG_MAX_CONTEXT_CHARS = 12_000;
export const MAX_RAG_QUERY_CHARS = 4_000;
const MAX_QUOTE_SNIPPET_CHARS = 280;

const uuidSchema = z.string().uuid();

export interface RetrieveRelevantChunksInput {
  userId: string;
  query: string;
  documentIds?: ReadonlyArray<string>;
  topK?: number;
  minSimilarity?: number;
  maxContextChars?: number;
  signal?: AbortSignal;
}

export interface RetrievedChunkSource {
  chunkId: string;
  documentId: string;
  documentVersionId: string;
  documentTitle: string;
  chunkIndex: number;
  pageStart: number;
  pageEnd: number;
  content: string;
  quoteSnippet: string;
  similarityScore: number;
  rank: number;
}

export interface RetrievalResult {
  query: string;
  sources: RetrievedChunkSource[];
  insufficientEvidence: boolean;
  totalContextChars: number;
}

export interface RetrievalServiceDeps {
  prisma: PrismaClient;
  embeddingProvider: QueryEmbeddingProvider;
  defaultTopK?: number;
  defaultMinSimilarity?: number;
  defaultMaxContextChars?: number;
}

function makeQuoteSnippet(content: string): string {
  const normalized = content.replace(/\s+/g, ' ').trim();
  if (normalized.length <= MAX_QUOTE_SNIPPET_CHARS) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_QUOTE_SNIPPET_CHARS - 3).trimEnd()}...`;
}

function validateRetrievalParams(
  input: RetrieveRelevantChunksInput,
  defaults: {
    topK: number;
    minSimilarity: number;
    maxContextChars: number;
  },
): {
  trimmedQuery: string;
  uniqueDocIds: string[] | null;
  topK: number;
  minSimilarity: number;
  maxContextChars: number;
} {
  if (!uuidSchema.safeParse(input.userId).success) {
    throw badRequest('Invalid user ID.', undefined, 'INVALID_USER_ID');
  }

  const trimmedQuery = typeof input.query === 'string' ? input.query.trim() : '';
  if (trimmedQuery.length === 0 || trimmedQuery.length > MAX_RAG_QUERY_CHARS) {
    throw badRequest(
      `Query must be between 1 and ${MAX_RAG_QUERY_CHARS} characters.`,
      undefined,
      'INVALID_QUERY',
    );
  }

  const topK = input.topK ?? defaults.topK;
  if (!Number.isInteger(topK) || topK < 1 || topK > 20) {
    throw badRequest(
      'topK must be an integer between 1 and 20.',
      undefined,
      'INVALID_RETRIEVAL_CONFIG',
    );
  }

  const minSimilarity = input.minSimilarity ?? defaults.minSimilarity;
  if (
    typeof minSimilarity !== 'number' ||
    !Number.isFinite(minSimilarity) ||
    minSimilarity < 0 ||
    minSimilarity > 1
  ) {
    throw badRequest(
      'minSimilarity must be a finite number between 0 and 1.',
      undefined,
      'INVALID_RETRIEVAL_CONFIG',
    );
  }

  const maxContextChars = input.maxContextChars ?? defaults.maxContextChars;
  if (!Number.isInteger(maxContextChars) || maxContextChars < 100 || maxContextChars > 100_000) {
    throw badRequest(
      'maxContextChars must be an integer between 100 and 100000.',
      undefined,
      'INVALID_RETRIEVAL_CONFIG',
    );
  }

  let uniqueDocIds: string[] | null = null;
  if (input.documentIds !== undefined) {
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const rawId of input.documentIds) {
      if (!uuidSchema.safeParse(rawId).success) {
        throw badRequest('Invalid document ID filter.', undefined, 'INVALID_DOCUMENT_ID');
      }
      if (!seen.has(rawId)) {
        seen.add(rawId);
        deduped.push(rawId);
      }
    }
    uniqueDocIds = deduped;
  }

  return {
    trimmedQuery,
    uniqueDocIds,
    topK,
    minSimilarity,
    maxContextChars,
  };
}

/**
 * Retrieves top-k active-version document chunks for an authenticated user using pgvector cosine distance.
 * Enforces user ownership, ACTIVE non-deleted documents, activeVersionId, and READY status in SQL.
 */
export async function retrieveRelevantChunks(
  deps: RetrievalServiceDeps,
  input: RetrieveRelevantChunksInput,
): Promise<RetrievalResult> {
  const { trimmedQuery, uniqueDocIds, topK, minSimilarity, maxContextChars } =
    validateRetrievalParams(input, {
      topK: deps.defaultTopK ?? DEFAULT_RAG_TOP_K,
      minSimilarity: deps.defaultMinSimilarity ?? DEFAULT_RAG_MIN_SIMILARITY,
      maxContextChars: deps.defaultMaxContextChars ?? DEFAULT_RAG_MAX_CONTEXT_CHARS,
    });

  if (deps.embeddingProvider.dimensions !== VECTOR_DIMENSIONS) {
    throw new EmbeddingError(
      'EMBEDDING_INVALID_CONFIG',
      `Retrieval requires a ${VECTOR_DIMENSIONS}-dimensional embedding provider.`,
      false,
    );
  }

  if (uniqueDocIds !== null && uniqueDocIds.length === 0) {
    return {
      query: trimmedQuery,
      sources: [],
      insufficientEvidence: true,
      totalContextChars: 0,
    };
  }

  // Validate documentIds ownership upfront without disclosing existence of cross-user documents.
  if (uniqueDocIds !== null) {
    try {
      const ownedDocs = await deps.prisma.document.findMany({
        where: {
          id: { in: uniqueDocIds },
          userId: input.userId,
          deletedAt: null,
          status: 'ACTIVE',
        },
        select: { id: true },
      });

      if (ownedDocs.length !== uniqueDocIds.length) {
        throw notFound('One or more requested documents were not found.');
      }
    } catch (err) {
      if (err instanceof AppError) {
        throw err;
      }
      throw new AppError(
        503,
        'RETRIEVAL_UNAVAILABLE',
        'Unable to verify document scope at this time.',
      );
    }
  }

  const queryVector = await deps.embeddingProvider.embedQuery(trimmedQuery, {
    signal: input.signal,
  });
  const vectorLiteral = formatPgVectorLiteral(queryVector, VECTOR_DIMENSIONS);
  const maxCosineDistance = Math.max(0, Math.min(2, 1 - minSimilarity));

  const docFilterSql =
    uniqueDocIds !== null
      ? Prisma.sql`AND d.id IN (${Prisma.join(uniqueDocIds.map((id) => Prisma.sql`${id}::uuid`))})`
      : Prisma.empty;

  let rows: Array<{
    chunk_id: string;
    document_id: string;
    document_version_id: string;
    document_title: string;
    chunk_index: number;
    page_start: number;
    page_end: number;
    content: string;
    similarity_score: number;
  }>;

  try {
    rows = await deps.prisma.$queryRaw`
      SELECT
        dc.id AS chunk_id,
        d.id AS document_id,
        dv.id AS document_version_id,
        d.title AS document_title,
        dc.chunk_index,
        dc.page_start,
        dc.page_end,
        dc.content,
        (1 - (dc.embedding <=> ${vectorLiteral}::vector))::float AS similarity_score
      FROM document_chunks dc
      INNER JOIN document_versions dv ON dv.id = dc.document_version_id
      INNER JOIN documents d ON d.id = dv.document_id
      WHERE d.user_id = ${input.userId}::uuid
        AND d.status = 'ACTIVE'
        AND d.deleted_at IS NULL
        AND dv.id = d.active_version_id
        AND dv.processing_status = 'READY'
        AND dc.embedding IS NOT NULL
        ${docFilterSql}
        AND (dc.embedding <=> ${vectorLiteral}::vector) <= ${maxCosineDistance}
      ORDER BY dc.embedding <=> ${vectorLiteral}::vector ASC
      LIMIT ${topK}
    `;
  } catch (err) {
    if (err instanceof AppError || err instanceof EmbeddingError) {
      throw err;
    }
    throw new AppError(
      503,
      'RETRIEVAL_UNAVAILABLE',
      'Unable to retrieve document context at this time.',
    );
  }

  const sources: RetrievedChunkSource[] = [];
  let totalContextChars = 0;

  for (const row of rows) {
    if (totalContextChars + row.content.length > maxContextChars) {
      break;
    }

    totalContextChars += row.content.length;
    const clampedScore = Math.max(0, Math.min(1, Number(row.similarity_score)));

    sources.push({
      chunkId: row.chunk_id,
      documentId: row.document_id,
      documentVersionId: row.document_version_id,
      documentTitle: row.document_title,
      chunkIndex: row.chunk_index,
      pageStart: row.page_start,
      pageEnd: row.page_end,
      content: row.content,
      quoteSnippet: makeQuoteSnippet(row.content),
      similarityScore: clampedScore,
      rank: sources.length + 1,
    });
  }

  return {
    query: trimmedQuery,
    sources,
    insufficientEvidence: sources.length === 0,
    totalContextChars,
  };
}
