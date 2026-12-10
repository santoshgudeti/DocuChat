import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { AppError, notFound, sanitizeErrorForLog } from '../utils/errors.js';
import type { StorageBackend } from './storage/local-storage.service.js';

export const MAX_DELETION_ATTEMPTS = 10;
const CLAIM_LEASE_SECONDS = 30;
const CONCURRENT_WAIT_TIMEOUT_MS = 3000;
const CONCURRENT_WAIT_POLL_MS = 25;

interface ClaimedDeletionTask {
  id: string;
  documentId: string;
  userId: string;
  storageKey: string;
  attempts: number;
  claimOwner: string;
}

function computeBackoffMs(attempts: number): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(60 * 60 * 1000, 30_000 * 2 ** exponent);
}

function isRecordNotFoundError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: string }).code === 'P2025'
  );
}

/**
 * Atomically claims eligible incomplete deletion tasks for a document via FOR UPDATE SKIP LOCKED
 * and sets a 30s lease (claim_owner / claim_expires_at). Transaction closes immediately before disk I/O.
 */
async function claimDeletionTasks(
  prisma: PrismaClient,
  documentId: string,
  options: { forceDirect: boolean; maxAttempts: number },
): Promise<ClaimedDeletionTask[]> {
  const claimOwner = randomUUID();

  const rows = await prisma.$queryRaw<
    Array<{
      id: string;
      document_id: string;
      user_id: string;
      storage_key: string;
      attempts: number;
      claim_owner: string;
    }>
  >`
    UPDATE storage_deletion_tasks
    SET claim_owner = ${claimOwner},
        claim_expires_at = NOW() + (${CLAIM_LEASE_SECONDS} * interval '1 second')
    WHERE id IN (
      SELECT id
      FROM storage_deletion_tasks
      WHERE document_id = ${documentId}::uuid
        AND completed_at IS NULL
        AND (claim_expires_at IS NULL OR claim_expires_at <= NOW())
        AND (${options.forceDirect}::boolean = true OR next_retry_at <= NOW())
        AND attempts < ${options.maxAttempts}
      ORDER BY created_at ASC
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id, document_id, user_id, storage_key, attempts, claim_owner
  `;

  return rows.map((row) => ({
    id: row.id,
    documentId: row.document_id,
    userId: row.user_id,
    storageKey: row.storage_key,
    attempts: row.attempts,
    claimOwner: row.claim_owner,
  }));
}

export async function finalizePurgeDeletedDocument(
  prisma: PrismaClient,
  storage: StorageBackend,
  documentId: string,
  userId: string,
): Promise<boolean> {
  const purged = await prisma.$transaction(async (tx) => {
    const lockedDocs = await tx.$queryRaw<Array<{ id: string; status: string }>>`
      SELECT id, status::text AS status
      FROM documents
      WHERE id = ${documentId}::uuid AND user_id = ${userId}::uuid
      FOR UPDATE
    `;

    const remainingIncomplete = await tx.storageDeletionTask.count({
      where: { documentId, completedAt: null },
    });
    if (remainingIncomplete > 0) {
      return false;
    }

    if (lockedDocs[0]) {
      const affectedMessages = await tx.$queryRaw<Array<{ message_id: string }>>`
        SELECT DISTINCT ms.message_id
        FROM message_sources ms
        INNER JOIN document_chunks dc ON dc.id = ms.document_chunk_id
        INNER JOIN document_versions dv ON dv.id = dc.document_version_id
        WHERE dv.document_id = ${documentId}::uuid
      `;

      if (affectedMessages.length > 0) {
        const messageIds = affectedMessages.map((row) => row.message_id);
        await tx.message.updateMany({
          where: { id: { in: messageIds } },
          data: { hasDeletedSources: true },
        });
      }

      await tx.document.deleteMany({
        where: { id: documentId, userId },
      });
    }

    await tx.storageDeletionTask.deleteMany({
      where: { documentId },
    });

    return true;
  });

  if (purged) {
    await storage.removeEmptyDocumentDir(userId, documentId).catch(() => undefined);
  }

  return purged;
}

export async function processDocumentDeletionTasks(
  prisma: PrismaClient,
  storage: StorageBackend,
  documentId: string,
  userId: string,
  options: { forceDirect?: boolean } = {},
): Promise<{ remaining: number; activeClaimCount: number; purged: boolean }> {
  const claimed = await claimDeletionTasks(prisma, documentId, {
    forceDirect: options.forceDirect ?? false,
    maxAttempts: MAX_DELETION_ATTEMPTS,
  });

  for (const task of claimed) {
    try {
      await storage.unlinkStorageKey(task.storageKey);
      await prisma.storageDeletionTask.updateMany({
        where: {
          id: task.id,
          completedAt: null,
          claimOwner: task.claimOwner,
        },
        data: {
          completedAt: new Date(),
          lastError: null,
          claimOwner: null,
          claimExpiresAt: null,
        },
      });
    } catch (err) {
      const nextRetryAt = new Date(Date.now() + computeBackoffMs(task.attempts + 1));
      try {
        await prisma.storageDeletionTask.updateMany({
          where: {
            id: task.id,
            completedAt: null,
            claimOwner: task.claimOwner,
          },
          data: {
            attempts: { increment: 1 },
            lastError: sanitizeErrorForLog(err),
            nextRetryAt,
            claimOwner: null,
            claimExpiresAt: null,
          },
        });
      } catch (updateErr) {
        if (!isRecordNotFoundError(updateErr)) {
          throw updateErr;
        }
      }
    }
  }

  const now = new Date();
  const [remaining, activeClaimCount] = await Promise.all([
    prisma.storageDeletionTask.count({
      where: { documentId, completedAt: null },
    }),
    prisma.storageDeletionTask.count({
      where: {
        documentId,
        completedAt: null,
        claimExpiresAt: { gt: now },
      },
    }),
  ]);

  if (remaining === 0) {
    const purged = await finalizePurgeDeletedDocument(prisma, storage, documentId, userId);
    return { remaining: 0, activeClaimCount: 0, purged };
  }

  return { remaining, activeClaimCount, purged: false };
}

/**
 * Three-phase permanent document deletion:
 * 1. Tombstone Document (DELETED) & persist decoupled StorageDeletionTask rows in a locked transaction.
 * 2. Claim & delete physical files via PostgreSQL FOR UPDATE SKIP LOCKED + claim leases (ENOENT idempotent).
 * 3. Cascade-delete DB records (marking affected assistant messages) ONLY once pending tasks == 0.
 */
export async function deleteOwnedDocument(
  prisma: PrismaClient,
  storage: StorageBackend,
  documentId: string,
  userId: string,
): Promise<{ deleted: true; id: string }> {
  let alreadyTombstoned = false;

  await prisma.$transaction(async (tx) => {
    const lockedDocs = await tx.$queryRaw<
      Array<{ id: string; status: string; deleted_at: Date | null }>
    >`
      SELECT id, status::text AS status, deleted_at
      FROM documents
      WHERE id = ${documentId}::uuid AND user_id = ${userId}::uuid
      FOR UPDATE
    `;

    const doc = lockedDocs[0];
    if (!doc) {
      const existingTasks = await tx.storageDeletionTask.count({
        where: { documentId, userId },
      });
      if (existingTasks === 0) {
        throw notFound('Document not found.');
      }
      alreadyTombstoned = true;
      return;
    }

    if (doc.status === 'DELETED' && doc.deleted_at !== null) {
      alreadyTombstoned = true;
      return;
    }

    const versions = await tx.documentVersion.findMany({
      where: { documentId },
      select: { storageKey: true },
    });

    await tx.document.update({
      where: { id: documentId },
      data: {
        status: 'DELETED',
        deletedAt: new Date(),
        activeVersionId: null,
      },
    });

    await tx.documentVersion.updateMany({
      where: {
        documentId,
        processingStatus: { in: ['PENDING', 'PROCESSING'] },
      },
      data: {
        processingStatus: 'FAILED',
        errorMessage: 'Document was deleted.',
        leaseOwner: null,
        leaseExpiresAt: null,
      },
    });

    for (const version of versions) {
      await tx.$executeRaw`
        INSERT INTO storage_deletion_tasks (id, document_id, user_id, storage_key, attempts, next_retry_at, created_at)
        VALUES (${randomUUID()}::uuid, ${documentId}::uuid, ${userId}::uuid, ${version.storageKey}, 0, NOW(), NOW())
        ON CONFLICT (storage_key) DO NOTHING
      `;
    }
  });

  let outcome = await processDocumentDeletionTasks(prisma, storage, documentId, userId, {
    forceDirect: true,
  });

  // If a concurrent DELETE or reconciler holds an active claim lease, wait briefly for it to finish.
  if (outcome.remaining > 0 && outcome.activeClaimCount > 0) {
    const deadline = Date.now() + CONCURRENT_WAIT_TIMEOUT_MS;
    while (outcome.remaining > 0 && outcome.activeClaimCount > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, CONCURRENT_WAIT_POLL_MS));
      outcome = await processDocumentDeletionTasks(prisma, storage, documentId, userId, {
        forceDirect: true,
      });
    }
  }

  if (outcome.remaining > 0) {
    throw new AppError(
      500,
      'PARTIAL_DELETION_FAILED',
      'Document was removed from your workspace, but stored file deletion failed and is queued for retry.',
      { remainingFiles: outcome.remaining, alreadyTombstoned },
    );
  }

  return { deleted: true, id: documentId };
}
