import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { AppError, notFound } from '../utils/errors.js';
import type { StorageBackend } from './storage/local-storage.service.js';

export const MAX_DELETION_ATTEMPTS = 10;

function computeBackoffMs(attempts: number): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(60 * 60 * 1000, 30_000 * 2 ** exponent);
}

function toSafeErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message.slice(0, 300);
  }
  return 'Storage deletion error';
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
): Promise<{ remaining: number; purged: boolean }> {
  const tasks = await prisma.storageDeletionTask.findMany({
    where: { documentId, completedAt: null },
    orderBy: { createdAt: 'asc' },
  });

  for (const task of tasks) {
    try {
      await storage.unlinkStorageKey(task.storageKey);
      await prisma.storageDeletionTask.updateMany({
        where: { id: task.id, completedAt: null },
        data: {
          completedAt: new Date(),
          lastError: null,
        },
      });
    } catch (err) {
      const nextAttempts = task.attempts + 1;
      const nextRetryAt = new Date(Date.now() + computeBackoffMs(nextAttempts));
      await prisma.storageDeletionTask.update({
        where: { id: task.id },
        data: {
          attempts: nextAttempts,
          lastError: toSafeErrorMessage(err),
          nextRetryAt,
        },
      });
    }
  }

  const remaining = await prisma.storageDeletionTask.count({
    where: { documentId, completedAt: null },
  });

  if (remaining === 0) {
    const purged = await finalizePurgeDeletedDocument(prisma, storage, documentId, userId);
    return { remaining: 0, purged };
  }

  return { remaining, purged: false };
}

/**
 * Three-phase permanent document deletion:
 * 1. Tombstone Document (DELETED) & persist decoupled StorageDeletionTask rows in a locked transaction.
 * 2. Delete all physical files for all versions (ENOENT treated idempotently).
 * 3. Cascade-delete DB records (marking affected assistant messages) ONLY once pending tasks == 0.
 */
export async function deleteOwnedDocument(
  prisma: PrismaClient,
  storage: StorageBackend,
  documentId: string,
  userId: string,
): Promise<{ deleted: true; id: string }> {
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
      return;
    }

    const versions = await tx.documentVersion.findMany({
      where: { documentId },
      select: { storageKey: true },
    });

    if (doc.status !== 'DELETED' || doc.deleted_at === null) {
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
    }

    for (const version of versions) {
      await tx.$executeRaw`
        INSERT INTO storage_deletion_tasks (id, document_id, user_id, storage_key, attempts, next_retry_at, created_at)
        VALUES (${randomUUID()}::uuid, ${documentId}::uuid, ${userId}::uuid, ${version.storageKey}, 0, NOW(), NOW())
        ON CONFLICT (storage_key) DO NOTHING
      `;
    }
  });

  const { remaining } = await processDocumentDeletionTasks(prisma, storage, documentId, userId);

  if (remaining > 0) {
    throw new AppError(
      500,
      'PARTIAL_DELETION_FAILED',
      'Document was removed from your workspace, but stored file deletion failed and is queued for retry.',
      { remainingFiles: remaining },
    );
  }

  return { deleted: true, id: documentId };
}
