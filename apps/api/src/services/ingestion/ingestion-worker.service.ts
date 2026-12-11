import type { PrismaClient } from '@prisma/client';
import { sanitizeErrorForLog } from '../../utils/errors.js';
import type { StorageBackend } from '../storage/local-storage.service.js';
import {
  replaceDocumentVersionChunksInTx,
  type PersistableDocumentChunk,
} from './chunk-persistence.service.js';
import { chunkExtractedPages } from './chunker.service.js';
import { EmbeddingError, type EmbeddingProvider } from './embedding.service.js';
import { PdfExtractionError, extractPdfFromStorage } from './pdf-extractor.service.js';

export const DEFAULT_WORKER_CONCURRENCY = 2;
export const DEFAULT_WORKER_LEASE_MS = 60_000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
export const DEFAULT_POLL_INTERVAL_MS = 2_000;
export const DEFAULT_MAX_INGEST_ATTEMPTS = 3;
export const DEFAULT_RETRY_BASE_DELAY_MS = 5_000;
export const DEFAULT_RETRY_MAX_DELAY_MS = 60_000;
export const DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS = 30_000;

export interface ClaimedIngestionJob {
  id: string;
  documentId: string;
  versionNumber: number;
  originalFilename: string;
  mimeType: string;
  fileSize: number;
  storageKey: string;
  attemptCount: number;
  leaseOwner: string;
}

export interface IngestionWorkerOptions {
  prisma: PrismaClient;
  storage: StorageBackend;
  embeddingProvider: EmbeddingProvider;
  maxUploadBytes: number;
  maxPages: number;
  maxChunks: number;
  maxExtractedChars: number;
  jobTimeoutMs: number;
  concurrency?: number;
  leaseMs?: number;
  heartbeatIntervalMs?: number;
  pollIntervalMs?: number;
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  shutdownDrainTimeoutMs?: number;
  onError?: (message: string) => void;
}

export interface IngestionWorker {
  start(): void;
  stop(): Promise<void>;
  notifyNewJob(): void;
  drainOnce(): Promise<number>;
  waitForIdle(): Promise<void>;
  getActiveCount(): number;
}

export class LeaseOrDocumentLostError extends Error {
  readonly reason: 'DOCUMENT_UNAVAILABLE' | 'LEASE_LOST';

  constructor(reason: 'DOCUMENT_UNAVAILABLE' | 'LEASE_LOST', message: string) {
    super(message);
    this.name = 'LeaseOrDocumentLostError';
    this.reason = reason;
  }
}

export function computeIngestRetryBackoffMs(
  attemptCount: number,
  baseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
  maxDelayMs = DEFAULT_RETRY_MAX_DELAY_MS,
): number {
  const exponent = Math.max(0, attemptCount - 1);
  return Math.min(maxDelayMs, baseDelayMs * 2 ** exponent);
}

/**
 * Transitions expired crashed PROCESSING jobs that already exhausted maxAttempts to FAILED,
 * then atomically claims up to `limit` due PENDING or expired-lease PROCESSING jobs via FOR UPDATE SKIP LOCKED.
 */
export async function claimNextIngestionJobs(
  prisma: PrismaClient,
  options: {
    limit: number;
    leaseMs: number;
    maxAttempts: number;
  },
): Promise<ClaimedIngestionJob[]> {
  if (options.limit <= 0) {
    return [];
  }

  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`
      UPDATE document_versions
      SET processing_status = 'FAILED',
          processed_at = NOW(),
          error_message = 'Document processing failed after exceeding maximum retry attempts.',
          lease_owner = NULL,
          lease_expires_at = NULL
      WHERE processing_status = 'PROCESSING'
        AND lease_expires_at IS NOT NULL
        AND lease_expires_at <= NOW()
        AND attempt_count >= ${options.maxAttempts}
    `;

    const rows = await tx.$queryRaw<
      Array<{
        id: string;
        document_id: string;
        version_number: number;
        original_filename: string;
        mime_type: string;
        file_size: number;
        storage_key: string;
        attempt_count: number;
        lease_owner: string;
      }>
    >`
      WITH candidate AS (
        SELECT dv.id
        FROM document_versions dv
        INNER JOIN documents d ON d.id = dv.document_id
        WHERE d.status = 'ACTIVE'
          AND d.deleted_at IS NULL
          AND dv.attempt_count < ${options.maxAttempts}
          AND (
            (dv.processing_status = 'PENDING' AND (dv.attempt_count = 0 OR dv.next_retry_at <= NOW()))
            OR (
              dv.processing_status = 'PROCESSING'
              AND dv.lease_expires_at IS NOT NULL
              AND dv.lease_expires_at <= NOW()
            )
          )
        ORDER BY dv.created_at ASC
        LIMIT ${options.limit}
        FOR UPDATE OF dv SKIP LOCKED
      )
      UPDATE document_versions dv
      SET processing_status = 'PROCESSING',
          lease_owner = gen_random_uuid()::text,
          lease_expires_at = NOW() + (${options.leaseMs} * interval '1 millisecond'),
          heartbeat_at = NOW(),
          started_at = COALESCE(dv.started_at, NOW()),
          attempt_count = dv.attempt_count + 1,
          error_message = NULL
      FROM candidate
      WHERE dv.id = candidate.id
      RETURNING
        dv.id,
        dv.document_id,
        dv.version_number,
        dv.original_filename,
        dv.mime_type,
        dv.file_size,
        dv.storage_key,
        dv.attempt_count,
        dv.lease_owner
    `;

    return rows.map((row) => ({
      id: row.id,
      documentId: row.document_id,
      versionNumber: row.version_number,
      originalFilename: row.original_filename,
      mimeType: row.mime_type,
      fileSize: row.file_size,
      storageKey: row.storage_key,
      attemptCount: row.attempt_count,
      leaseOwner: row.lease_owner,
    }));
  });
}

/**
 * Renews a job's lease using PostgreSQL NOW(), fenced strictly to matching leaseOwner,
 * unexpired lease, PROCESSING state, and ACTIVE non-deleted parent document.
 */
export async function renewJobLeaseHeartbeat(
  prisma: PrismaClient,
  documentVersionId: string,
  leaseOwner: string,
  leaseMs: number,
): Promise<boolean> {
  const updatedCount = await prisma.$executeRaw`
    UPDATE document_versions dv
    SET heartbeat_at = NOW(),
        lease_expires_at = NOW() + (${leaseMs} * interval '1 millisecond')
    FROM documents d
    WHERE dv.id = ${documentVersionId}::uuid
      AND d.id = dv.document_id
      AND d.status = 'ACTIVE'
      AND d.deleted_at IS NULL
      AND dv.processing_status = 'PROCESSING'
      AND dv.lease_owner = ${leaseOwner}
      AND dv.lease_expires_at IS NOT NULL
      AND dv.lease_expires_at > NOW()
  `;

  return updatedCount === 1;
}

/**
 * Atomically promotes a processed DocumentVersion to READY and updates documents.activeVersionId.
 * Locks parent Document first, then DocumentVersion, verifying active document status and valid unexpired lease.
 */
export async function promoteDocumentVersionAtomically(
  prisma: PrismaClient,
  params: {
    documentId: string;
    documentVersionId: string;
    leaseOwner: string;
    pageCount: number;
    chunks: ReadonlyArray<PersistableDocumentChunk>;
    expectedDimensions: number;
  },
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    // Lock parent Document first (matches deletion lock order to prevent deadlocks).
    const lockedDocs = await tx.$queryRaw<
      Array<{ id: string; status: string; deleted_at: Date | null }>
    >`
      SELECT id, status::text AS status, deleted_at
      FROM documents
      WHERE id = ${params.documentId}::uuid
      FOR UPDATE
    `;

    const doc = lockedDocs[0];
    if (!doc || doc.status !== 'ACTIVE' || doc.deleted_at !== null) {
      throw new LeaseOrDocumentLostError(
        'DOCUMENT_UNAVAILABLE',
        'Parent document is deleted or no longer active.',
      );
    }

    const lockedVersions = await tx.$queryRaw<
      Array<{
        id: string;
        processing_status: string;
        lease_owner: string | null;
        lease_valid: boolean;
        original_filename: string;
        mime_type: string;
        file_size: number;
      }>
    >`
      SELECT
        id,
        processing_status::text AS processing_status,
        lease_owner,
        (lease_expires_at IS NOT NULL AND lease_expires_at > NOW()) AS lease_valid,
        original_filename,
        mime_type,
        file_size
      FROM document_versions
      WHERE id = ${params.documentVersionId}::uuid
        AND document_id = ${params.documentId}::uuid
      FOR UPDATE
    `;

    const ver = lockedVersions[0];
    if (
      !ver ||
      ver.processing_status !== 'PROCESSING' ||
      ver.lease_owner !== params.leaseOwner ||
      !ver.lease_valid
    ) {
      throw new LeaseOrDocumentLostError(
        'LEASE_LOST',
        'Worker lost lease ownership before promotion.',
      );
    }

    await replaceDocumentVersionChunksInTx(tx, {
      documentId: params.documentId,
      documentVersionId: params.documentVersionId,
      chunks: params.chunks,
      expectedDimensions: params.expectedDimensions,
    });

    await tx.$executeRaw`
      UPDATE document_versions
      SET processing_status = 'READY',
          page_count = ${params.pageCount},
          processed_at = NOW(),
          error_message = NULL,
          lease_owner = NULL,
          lease_expires_at = NULL
      WHERE id = ${params.documentVersionId}::uuid
        AND processing_status = 'PROCESSING'
        AND lease_owner = ${params.leaseOwner}
    `;

    await tx.$executeRaw`
      UPDATE documents
      SET active_version_id = ${params.documentVersionId}::uuid,
          original_filename = ${ver.original_filename},
          mime_type = ${ver.mime_type},
          file_size = ${ver.file_size},
          updated_at = NOW()
      WHERE id = ${params.documentId}::uuid
        AND status = 'ACTIVE'
        AND deleted_at IS NULL
    `;
  });
}

function redactProviderSecrets(message: string): string {
  return message
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '<redacted-key>')
    .replace(/((?:key|api_?key|token|secret)=)[^&\s'"]+/gi, '$1<redacted>')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1<redacted>')
    .slice(0, 300);
}

function classifyIngestionFailure(err: unknown): {
  retryable: boolean;
  safeMessage: string;
} {
  if (err instanceof PdfExtractionError) {
    return {
      retryable: err.retryable,
      safeMessage: redactProviderSecrets(sanitizeErrorForLog(err)),
    };
  }

  if (err instanceof EmbeddingError) {
    return {
      retryable: err.retryable,
      safeMessage: redactProviderSecrets(sanitizeErrorForLog(err)),
    };
  }

  return {
    retryable: true,
    safeMessage:
      redactProviderSecrets(sanitizeErrorForLog(err)) || 'Document processing failed.',
  };
}

/**
 * Transitions a failed PROCESSING job either back to PENDING (with backoff) or permanently FAILED,
 * strictly fenced to the active leaseOwner and unexpired lease.
 */
export async function recordFencedJobFailure(
  prisma: PrismaClient,
  params: {
    documentVersionId: string;
    leaseOwner: string;
    attemptCount: number;
    maxAttempts: number;
    retryBaseDelayMs: number;
    retryMaxDelayMs: number;
    error: unknown;
  },
): Promise<'RETRIED' | 'FAILED' | 'FENCED'> {
  const { retryable, safeMessage } = classifyIngestionFailure(params.error);
  const shouldRetry = retryable && params.attemptCount < params.maxAttempts;

  if (shouldRetry) {
    const backoffMs = computeIngestRetryBackoffMs(
      params.attemptCount,
      params.retryBaseDelayMs,
      params.retryMaxDelayMs,
    );

    const updated = await prisma.$executeRaw`
      UPDATE document_versions dv
      SET processing_status = 'PENDING',
          next_retry_at = NOW() + (${backoffMs} * interval '1 millisecond'),
          error_message = ${safeMessage},
          lease_owner = NULL,
          lease_expires_at = NULL
      FROM documents d
      WHERE dv.id = ${params.documentVersionId}::uuid
        AND d.id = dv.document_id
        AND d.status = 'ACTIVE'
        AND d.deleted_at IS NULL
        AND dv.processing_status = 'PROCESSING'
        AND dv.lease_owner = ${params.leaseOwner}
        AND dv.lease_expires_at IS NOT NULL
        AND dv.lease_expires_at > NOW()
    `;

    return updated === 1 ? 'RETRIED' : 'FENCED';
  }

  const finalMessage =
    retryable && params.attemptCount >= params.maxAttempts
      ? `Processing failed after ${params.attemptCount} attempts: ${safeMessage}`.slice(0, 300)
      : safeMessage.slice(0, 300);

  const updated = await prisma.$executeRaw`
    UPDATE document_versions dv
    SET processing_status = 'FAILED',
        processed_at = NOW(),
        error_message = ${finalMessage},
        lease_owner = NULL,
        lease_expires_at = NULL
    FROM documents d
    WHERE dv.id = ${params.documentVersionId}::uuid
      AND d.id = dv.document_id
      AND d.status = 'ACTIVE'
      AND d.deleted_at IS NULL
      AND dv.processing_status = 'PROCESSING'
      AND dv.lease_owner = ${params.leaseOwner}
      AND dv.lease_expires_at IS NOT NULL
      AND dv.lease_expires_at > NOW()
  `;

  return updated === 1 ? 'FAILED' : 'FENCED';
}

/**
 * In-process background ingestion worker pool backed by PostgreSQL leases and FOR UPDATE SKIP LOCKED.
 */
export function createIngestionWorker(options: IngestionWorkerOptions): IngestionWorker {
  const concurrency = options.concurrency ?? DEFAULT_WORKER_CONCURRENCY;
  const leaseMs = options.leaseMs ?? DEFAULT_WORKER_LEASE_MS;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_INGEST_ATTEMPTS;
  const retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  const retryMaxDelayMs = options.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
  const shutdownDrainTimeoutMs =
    options.shutdownDrainTimeoutMs ?? DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS;
  const logError = options.onError ?? ((msg: string) => console.error(msg));

  if (concurrency < 1 || leaseMs <= 0 || heartbeatIntervalMs <= 0 || maxAttempts < 1) {
    throw new Error('Invalid ingestion worker configuration.');
  }

  const activeJobs = new Set<Promise<void>>();
  const shutdownAbortController = new AbortController();
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  let stopPromise: Promise<void> | null = null;
  let claimInFlight: Promise<number> | null = null;
  let drainPending = false;

  async function processClaimedJob(job: ClaimedIngestionJob): Promise<void> {
    const jobAbortController = new AbortController();
    let heartbeatStopped = false;

    const onShutdownAbort = () => jobAbortController.abort();
    if (shutdownAbortController.signal.aborted) {
      jobAbortController.abort();
    } else {
      shutdownAbortController.signal.addEventListener('abort', onShutdownAbort, { once: true });
    }

    const heartbeatTimer = setInterval(() => {
      if (heartbeatStopped || jobAbortController.signal.aborted) {
        return;
      }
      void renewJobLeaseHeartbeat(options.prisma, job.id, job.leaseOwner, leaseMs)
        .then((stillHeld) => {
          if (!stillHeld) {
            jobAbortController.abort();
          }
        })
        .catch(() => undefined);
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();

    try {
      // Confirm document is still active and lease is currently valid before starting extraction.
      const preCheckOk = await renewJobLeaseHeartbeat(
        options.prisma,
        job.id,
        job.leaseOwner,
        leaseMs,
      );
      if (!preCheckOk) {
        throw new LeaseOrDocumentLostError(
          'LEASE_LOST',
          'Job lease or active document check failed prior to extraction.',
        );
      }

      console.info(
        `[ingest] claimed versionId=${job.id} documentId=${job.documentId} attempt=${job.attemptCount}`,
      );

      const extracted = await extractPdfFromStorage({
        storage: options.storage,
        storageKey: job.storageKey,
        maxBytes: options.maxUploadBytes,
        maxPages: options.maxPages,
        maxExtractedChars: options.maxExtractedChars,
        timeoutMs: options.jobTimeoutMs,
        signal: jobAbortController.signal,
      });

      const chunkDrafts = chunkExtractedPages(extracted.pages, {
        maxChunks: options.maxChunks,
      });

      console.info(
        `[ingest] extracted versionId=${job.id} pages=${extracted.pageCount} chars=${extracted.totalChars} chunks=${chunkDrafts.length}`,
      );

      const embeddings = await options.embeddingProvider.embedDocuments(
        chunkDrafts.map((chunk) => chunk.content),
        { signal: jobAbortController.signal },
      );

      if (embeddings.length !== chunkDrafts.length) {
        throw new EmbeddingError(
          'EMBEDDING_INVALID_RESPONSE',
          `Embedding count mismatch (${embeddings.length} vs ${chunkDrafts.length}).`,
          false,
        );
      }

      console.info(
        `[ingest] embedded versionId=${job.id} vectors=${embeddings.length}`,
      );

      const persistableChunks: PersistableDocumentChunk[] = chunkDrafts.map((draft, idx) => ({
        ...draft,
        embedding: embeddings[idx]!,
      }));

      await promoteDocumentVersionAtomically(options.prisma, {
        documentId: job.documentId,
        documentVersionId: job.id,
        leaseOwner: job.leaseOwner,
        pageCount: extracted.pageCount,
        chunks: persistableChunks,
        expectedDimensions: options.embeddingProvider.dimensions,
      });

      console.info(`[ingest] ready versionId=${job.id} documentId=${job.documentId}`);
    } catch (err) {
      if (err instanceof LeaseOrDocumentLostError) {
        logError(`[ingest] lease lost versionId=${job.id} reason=${err.reason}`);
        return;
      }

      const { safeMessage } = classifyIngestionFailure(err);

      try {
        const outcome = await recordFencedJobFailure(options.prisma, {
          documentVersionId: job.id,
          leaseOwner: job.leaseOwner,
          attemptCount: job.attemptCount,
          maxAttempts,
          retryBaseDelayMs,
          retryMaxDelayMs,
          error: err,
        });
        logError(
          `[ingest] failed versionId=${job.id} attempt=${job.attemptCount} outcome=${outcome} error=${safeMessage}`,
        );
      } catch (failureErr) {
        logError(`Ingestion failure update error: ${sanitizeErrorForLog(failureErr)}`);
      }
    } finally {
      heartbeatStopped = true;
      clearInterval(heartbeatTimer);
      shutdownAbortController.signal.removeEventListener('abort', onShutdownAbort);
    }
  }

  async function drainOnce(): Promise<number> {
    if (stopped) {
      return 0;
    }

    if (claimInFlight) {
      drainPending = true;
      return claimInFlight;
    }

    claimInFlight = (async () => {
      try {
        const openSlots = concurrency - activeJobs.size;
        if (openSlots <= 0 || stopped) {
          return 0;
        }

        const claimed = await claimNextIngestionJobs(options.prisma, {
          limit: openSlots,
          leaseMs,
          maxAttempts,
        });

        for (const job of claimed) {
          const jobPromise = processClaimedJob(job).finally(() => {
            activeJobs.delete(jobPromise);
            if (!stopped) {
              void drainOnce().catch((err) => {
                logError(`Ingestion follow-up drain error: ${sanitizeErrorForLog(err)}`);
              });
            }
          });
          activeJobs.add(jobPromise);
        }

        return claimed.length;
      } finally {
        claimInFlight = null;
        if (drainPending && !stopped) {
          drainPending = false;
          void drainOnce().catch((err) => {
            logError(`Ingestion queued drain error: ${sanitizeErrorForLog(err)}`);
          });
        }
      }
    })();

    return claimInFlight;
  }

  async function waitForIdle(): Promise<void> {
    if (claimInFlight) {
      await claimInFlight.catch(() => undefined);
    }
    while (activeJobs.size > 0) {
      await Promise.allSettled(Array.from(activeJobs));
      if (claimInFlight) {
        await claimInFlight.catch(() => undefined);
      }
    }
  }

  function notifyNewJob(): void {
    if (stopped) {
      return;
    }
    void drainOnce().catch((err) => {
      logError(`Ingestion notification drain error: ${sanitizeErrorForLog(err)}`);
    });
  }

  function start(): void {
    if (stopped || pollTimer) {
      return;
    }
    console.info(
      `[ingest] worker started concurrency=${concurrency} pollIntervalMs=${pollIntervalMs}`,
    );
    notifyNewJob();
    pollTimer = setInterval(() => {
      notifyNewJob();
    }, pollIntervalMs);
    pollTimer.unref?.();
  }

  async function stop(): Promise<void> {
    if (stopPromise) {
      return stopPromise;
    }

    stopped = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }

    stopPromise = (async () => {
      if (claimInFlight) {
        await claimInFlight.catch(() => undefined);
      }

      if (activeJobs.size === 0) {
        return;
      }

      let graceTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          waitForIdle(),
          new Promise<void>((resolve) => {
            graceTimer = setTimeout(() => {
              shutdownAbortController.abort();
              resolve();
            }, shutdownDrainTimeoutMs);
            graceTimer.unref?.();
          }),
        ]);
        await waitForIdle();
      } finally {
        if (graceTimer) {
          clearTimeout(graceTimer);
        }
      }
    })();

    return stopPromise;
  }

  return {
    start,
    stop,
    notifyNewJob,
    drainOnce,
    waitForIdle,
    getActiveCount: () => activeJobs.size,
  };
}
