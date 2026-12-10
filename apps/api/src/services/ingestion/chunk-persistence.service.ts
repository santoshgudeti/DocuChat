import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { badRequest, notFound } from '../../utils/errors.js';
import type { DocumentChunkDraft } from './chunker.service.js';
import { validateAndNormalizeVector } from './embedding.service.js';

export const VECTOR_DIMENSIONS = 768;
export const DEFAULT_CHUNK_INSERT_BATCH_SIZE = 100;

export interface PersistableDocumentChunk extends DocumentChunkDraft {
  id?: string;
  embedding: ReadonlyArray<number>;
}

export interface PersistDocumentChunksInput {
  documentId: string;
  documentVersionId: string;
  chunks: ReadonlyArray<PersistableDocumentChunk>;
  expectedDimensions?: number;
  insertBatchSize?: number;
}

export function formatPgVectorLiteral(
  vector: ReadonlyArray<number>,
  expectedDimensions = VECTOR_DIMENSIONS,
): string {
  const normalized = validateAndNormalizeVector(vector, expectedDimensions);
  return `[${normalized.join(',')}]`;
}

function validatePersistableChunks(
  chunks: ReadonlyArray<PersistableDocumentChunk>,
  expectedDimensions: number,
): Array<{
  id: string;
  chunkIndex: number;
  content: string;
  pageStart: number;
  pageEnd: number;
  vectorLiteral: string;
  metadataJson: string | null;
}> {
  if (chunks.length === 0) {
    throw badRequest('At least one chunk is required for persistence.', undefined, 'NO_CHUNKS_TO_PERSIST');
  }

  const seenIndices = new Set<number>();
  return chunks.map((chunk) => {
    if (!Number.isInteger(chunk.chunkIndex) || chunk.chunkIndex < 0) {
      throw badRequest('Chunk index must be a non-negative integer.', undefined, 'INVALID_CHUNK_DATA');
    }
    if (seenIndices.has(chunk.chunkIndex)) {
      throw badRequest(`Duplicate chunk index ${chunk.chunkIndex}.`, undefined, 'INVALID_CHUNK_DATA');
    }
    seenIndices.add(chunk.chunkIndex);

    if (typeof chunk.content !== 'string' || chunk.content.trim().length === 0) {
      throw badRequest('Chunk content must be non-empty.', undefined, 'INVALID_CHUNK_DATA');
    }

    if (!Number.isInteger(chunk.pageStart) || chunk.pageStart < 1 || !Number.isInteger(chunk.pageEnd) || chunk.pageEnd < chunk.pageStart) {
      throw badRequest('Chunk page bounds are invalid.', undefined, 'INVALID_CHUNK_DATA');
    }

    return {
      id: chunk.id ?? randomUUID(),
      chunkIndex: chunk.chunkIndex,
      content: chunk.content,
      pageStart: chunk.pageStart,
      pageEnd: chunk.pageEnd,
      vectorLiteral: formatPgVectorLiteral(chunk.embedding, expectedDimensions),
      metadataJson: chunk.metadata ? JSON.stringify(chunk.metadata) : null,
    };
  });
}

/**
 * Replaces all chunks and pgvector embeddings for a specific document version inside an active transaction.
 * Verifies parent document ownership/pairing and uses parameterized SQL batches so any failure rolls back completely.
 */
export async function replaceDocumentVersionChunksInTx(
  tx: Prisma.TransactionClient,
  input: PersistDocumentChunksInput,
): Promise<{ insertedCount: number }> {
  const expectedDimensions = input.expectedDimensions ?? VECTOR_DIMENSIONS;
  const insertBatchSize = input.insertBatchSize ?? DEFAULT_CHUNK_INSERT_BATCH_SIZE;

  if (!Number.isInteger(insertBatchSize) || insertBatchSize < 1 || insertBatchSize > 500) {
    throw badRequest('insertBatchSize must be an integer between 1 and 500.', undefined, 'INVALID_BATCH_SIZE');
  }

  const prepared = validatePersistableChunks(input.chunks, expectedDimensions);

  const lockedVersions = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT dv.id
    FROM document_versions dv
    INNER JOIN documents d ON d.id = dv.document_id
    WHERE dv.id = ${input.documentVersionId}::uuid
      AND dv.document_id = ${input.documentId}::uuid
      AND d.status = 'ACTIVE'
      AND d.deleted_at IS NULL
    FOR UPDATE
  `;

  if (!lockedVersions[0]) {
    throw notFound('Target document version is missing or no longer active.');
  }

  await tx.$executeRaw`
    DELETE FROM document_chunks
    WHERE document_version_id = ${input.documentVersionId}::uuid
  `;

  for (let start = 0; start < prepared.length; start += insertBatchSize) {
    const batch = prepared.slice(start, start + insertBatchSize);
    const valuesSql = batch.map(
      (row) => Prisma.sql`(
        ${row.id}::uuid,
        ${input.documentVersionId}::uuid,
        ${row.chunkIndex},
        ${row.content},
        ${row.pageStart},
        ${row.pageEnd},
        ${row.vectorLiteral}::vector,
        ${row.metadataJson}::jsonb,
        NOW()
      )`,
    );

    await tx.$executeRaw`
      INSERT INTO document_chunks (
        id,
        document_version_id,
        chunk_index,
        content,
        page_start,
        page_end,
        embedding,
        metadata,
        created_at
      )
      VALUES ${Prisma.join(valuesSql)}
    `;
  }

  return { insertedCount: prepared.length };
}

/**
 * Persists extracted chunks and pgvector embeddings for a document version inside one PostgreSQL transaction.
 * Guarantees all-or-nothing storage with zero partial chunk sets on failure.
 */
export async function persistDocumentVersionChunks(
  prisma: PrismaClient,
  input: PersistDocumentChunksInput,
): Promise<{ insertedCount: number }> {
  return prisma.$transaction((tx) => replaceDocumentVersionChunksInTx(tx, input));
}
