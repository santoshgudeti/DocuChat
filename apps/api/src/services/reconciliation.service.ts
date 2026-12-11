import fs from 'node:fs/promises';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import {
  MAX_DELETION_ATTEMPTS,
  finalizePurgeDeletedDocument,
  processDocumentDeletionTasks,
} from './deletion.service.js';
import {
  TEMP_DIR_NAME,
  ensureStorageDirectories,
  removeEmptyDocAndUserDirs,
  safeUnlinkPath,
  type StorageBackend,
} from './storage/local-storage.service.js';

export interface ReconciliationOptions {
  tempFileTtlMs?: number;
  partFileTtlMs?: number;
  orphanMinAgeMs?: number;
  now?: Date;
}

export interface ReconciliationReport {
  retriedDocuments: number;
  finalizedDocuments: number;
  cleanedTempFiles: number;
  cleanedPartFiles: number;
  cleanedOrphanFiles: number;
}

const DEFAULT_TEMP_TTL_MS = 15 * 60 * 1000;
const DEFAULT_PART_TTL_MS = 5 * 60 * 1000;
const DEFAULT_ORPHAN_MIN_AGE_MS = 10 * 60 * 1000;

async function listDirEntriesSafe(dirPath: string) {
  try {
    return await fs.readdir(dirPath, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }
}

/**
 * Reconciles pending StorageDeletionTask entries, stale _tmp/.part files,
 * and aged canonical orphan files that have no DocumentVersion or StorageDeletionTask reference.
 */
export async function reconcileStorageAndDeletions(
  prisma: PrismaClient,
  storageRoot: string,
  storage: StorageBackend,
  options: ReconciliationOptions = {},
): Promise<ReconciliationReport> {
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const tempFileTtlMs = options.tempFileTtlMs ?? DEFAULT_TEMP_TTL_MS;
  const partFileTtlMs = options.partFileTtlMs ?? DEFAULT_PART_TTL_MS;
  const orphanMinAgeMs = options.orphanMinAgeMs ?? DEFAULT_ORPHAN_MIN_AGE_MS;

  const report: ReconciliationReport = {
    retriedDocuments: 0,
    finalizedDocuments: 0,
    cleanedTempFiles: 0,
    cleanedPartFiles: 0,
    cleanedOrphanFiles: 0,
  };

  await ensureStorageDirectories(storageRoot);

  // 1. Retry due StorageDeletionTask items before scanning for orphans.
  // Use PostgreSQL NOW() by default to avoid Node/DB clock-skew inconsistencies;
  // honor options.now only when callers/tests explicitly inject a deterministic clock.
  const dueTasks = options.now
    ? await prisma.storageDeletionTask.findMany({
        where: {
          completedAt: null,
          nextRetryAt: { lte: options.now },
          attempts: { lt: MAX_DELETION_ATTEMPTS },
          OR: [{ claimExpiresAt: null }, { claimExpiresAt: { lte: options.now } }],
        },
        select: { documentId: true, userId: true },
        distinct: ['documentId'],
      })
    : await prisma.$queryRaw<Array<{ documentId: string; userId: string }>>`
        SELECT DISTINCT document_id AS "documentId", user_id AS "userId"
        FROM storage_deletion_tasks
        WHERE completed_at IS NULL
          AND next_retry_at <= NOW()
          AND attempts < ${MAX_DELETION_ATTEMPTS}
          AND (claim_expires_at IS NULL OR claim_expires_at <= NOW())
      `;

  for (const item of dueTasks) {
    report.retriedDocuments += 1;
    const outcome = await processDocumentDeletionTasks(
      prisma,
      storage,
      item.documentId,
      item.userId,
      { forceDirect: false },
    );
    if (outcome.purged) {
      report.finalizedDocuments += 1;
    }
  }

  // Finalize any tombstoned documents whose deletion tasks completed prior to a crash
  const tombstonedDocs = await prisma.document.findMany({
    where: {
      OR: [{ status: 'DELETED' }, { deletedAt: { not: null } }],
    },
    select: { id: true, userId: true },
  });

  for (const doc of tombstonedDocs) {
    const remaining = await prisma.storageDeletionTask.count({
      where: { documentId: doc.id, completedAt: null },
    });
    if (remaining === 0) {
      const purged = await finalizePurgeDeletedDocument(prisma, storage, doc.id, doc.userId);
      if (purged) {
        report.finalizedDocuments += 1;
      }
    }
  }

  // 2. Sweep stale _tmp staging files
  const canonicalRoot = path.resolve(storageRoot);
  const tmpDir = path.join(canonicalRoot, TEMP_DIR_NAME);
  for (const entry of await listDirEntriesSafe(tmpDir)) {
    if (!entry.isFile()) continue;
    const fullPath = path.join(tmpDir, entry.name);
    const stat = await fs.stat(fullPath).catch(() => null);
    if (stat && nowMs - stat.mtimeMs >= tempFileTtlMs) {
      const res = await safeUnlinkPath(fullPath);
      if (res.removed && !res.wasMissing) {
        report.cleanedTempFiles += 1;
      }
    }
  }

  // 3. Sweep stale .part files, aged unreferenced canonical .pdf orphans, and empty directories
  for (const userEntry of await listDirEntriesSafe(canonicalRoot)) {
    if (
      !userEntry.isDirectory() ||
      userEntry.name === TEMP_DIR_NAME ||
      userEntry.name === 'lost+found' ||
      userEntry.name.startsWith('.')
    ) {
      continue;
    }
    const userDir = path.join(canonicalRoot, userEntry.name);

    for (const docEntry of await listDirEntriesSafe(userDir)) {
      if (!docEntry.isDirectory()) continue;
      const docDir = path.join(userDir, docEntry.name);
      let cleanedInsideDocDir = false;

      for (const fileEntry of await listDirEntriesSafe(docDir)) {
        if (!fileEntry.isFile()) continue;
        const fullPath = path.join(docDir, fileEntry.name);
        const stat = await fs.stat(fullPath).catch(() => null);
        if (!stat) continue;

        const ageMs = nowMs - stat.mtimeMs;

        if (fileEntry.name.endsWith('.part')) {
          if (ageMs >= partFileTtlMs) {
            const res = await safeUnlinkPath(fullPath);
            if (res.removed && !res.wasMissing) {
              report.cleanedPartFiles += 1;
              cleanedInsideDocDir = true;
            }
          }
          continue;
        }

        if (ageMs < orphanMinAgeMs) {
          continue;
        }

        const storageKey = `${userEntry.name}/${docEntry.name}/${fileEntry.name}`;
        const [referencedVersion, referencedTask] = await Promise.all([
          prisma.documentVersion.findUnique({
            where: { storageKey },
            select: { id: true },
          }),
          prisma.storageDeletionTask.findUnique({
            where: { storageKey },
            select: { id: true },
          }),
        ]);

        if (!referencedVersion && !referencedTask) {
          const res = await safeUnlinkPath(fullPath);
          if (res.removed && !res.wasMissing) {
            report.cleanedOrphanFiles += 1;
            cleanedInsideDocDir = true;
          }
        }
      }

      if (cleanedInsideDocDir) {
        await removeEmptyDocAndUserDirs(canonicalRoot, userEntry.name, docEntry.name).catch(
          () => undefined,
        );
      }
    }
  }

  return report;
}
