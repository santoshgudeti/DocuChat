import { randomUUID } from 'node:crypto';
import type { Document, DocumentVersion, PrismaClient } from '@prisma/client';
import type { DocumentDetailDto, DocumentSummaryDto, DocumentVersionDto } from '@docuchat/shared';
import { AppError, conflict, notFound } from '../utils/errors.js';
import {
  buildVersionStorageKey,
  moveStagedFileToPermanent,
  removeEmptyDocAndUserDirs,
  resolveStoragePath,
  safeUnlinkPath,
  sanitizeOriginalFilename,
  validateAndHashPdfFile,
  type StorageBackend,
} from './storage/local-storage.service.js';

// Fixed 64-bit integer advisory lock key serializing global queue admission across users.
export const INGEST_ADMISSION_LOCK_KEY = 73910421;

export interface UploadAdmissionConfig {
  storage?: StorageBackend;
  storageRoot: string;
  maxUploadBytes: number;
  maxGlobalQueued: number;
  maxUserOutstanding: number;
}

async function persistStagedUpload(
  config: UploadAdmissionConfig,
  stagedFilePath: string,
  storageKey: string,
): Promise<void> {
  if (config.storage?.storeStagedFile) {
    await config.storage.storeStagedFile(stagedFilePath, storageKey);
    return;
  }
  await moveStagedFileToPermanent(stagedFilePath, config.storageRoot, storageKey);
}

async function cleanupFailedUpload(
  config: UploadAdmissionConfig,
  userId: string,
  documentId: string,
  storageKey: string,
): Promise<void> {
  if (config.storage) {
    await config.storage.unlinkStorageKey(storageKey).catch(() => undefined);
    await config.storage.removeEmptyDocumentDir(userId, documentId).catch(() => undefined);
    return;
  }
  const targetPath = resolveStoragePath(config.storageRoot, storageKey);
  await safeUnlinkPath(targetPath).catch(() => undefined);
  await removeEmptyDocAndUserDirs(config.storageRoot, userId, documentId).catch(() => undefined);
}

export function toDocumentVersionDto(version: DocumentVersion): DocumentVersionDto {
  return {
    id: version.id,
    documentId: version.documentId,
    versionNumber: version.versionNumber,
    originalFilename: version.originalFilename,
    mimeType: version.mimeType,
    fileSize: version.fileSize,
    contentHash: version.contentHash,
    processingStatus: version.processingStatus,
    errorMessage: version.errorMessage,
    pageCount: version.pageCount,
    summary: version.summary,
    attemptCount: version.attemptCount,
    createdAt: version.createdAt.toISOString(),
    processedAt: version.processedAt ? version.processedAt.toISOString() : null,
  };
}

export function toDocumentSummaryDto(
  doc: Document,
  activeVersion?: DocumentVersion | null,
  latestVersion?: DocumentVersion | null,
): DocumentSummaryDto {
  return {
    id: doc.id,
    title: doc.title,
    originalFilename: doc.originalFilename,
    mimeType: doc.mimeType,
    fileSize: doc.fileSize,
    status: doc.status,
    activeVersionId: doc.activeVersionId,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
    ...(activeVersion !== undefined
      ? { activeVersion: activeVersion ? toDocumentVersionDto(activeVersion) : null }
      : {}),
    ...(latestVersion !== undefined
      ? { latestVersion: latestVersion ? toDocumentVersionDto(latestVersion) : null }
      : {}),
  };
}

function deriveTitle(explicitTitle: string | undefined, sanitizedFilename: string): string {
  const trimmed = explicitTitle?.trim();
  if (trimmed && trimmed.length > 0) {
    return trimmed.slice(0, 200);
  }
  const withoutExt = sanitizedFilename.replace(/\.pdf$/i, '').trim();
  return withoutExt.length > 0 ? withoutExt : 'Untitled Document';
}

async function assertAdmissionCapacity(
  tx: Omit<PrismaClient, '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'>,
  userId: string,
  config: UploadAdmissionConfig,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${INGEST_ADMISSION_LOCK_KEY})`;
  await tx.$executeRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR UPDATE`;

  const globalQueued = await tx.documentVersion.count({
    where: {
      processingStatus: 'PENDING',
      document: { status: 'ACTIVE', deletedAt: null },
    },
  });
  if (globalQueued >= config.maxGlobalQueued) {
    throw new AppError(
      503,
      'INGEST_QUEUE_FULL',
      'The document processing queue is full. Please try again later.',
    );
  }

  const userOutstanding = await tx.documentVersion.count({
    where: {
      processingStatus: { in: ['PENDING', 'PROCESSING'] },
      document: { userId, status: 'ACTIVE', deletedAt: null },
    },
  });
  if (userOutstanding >= config.maxUserOutstanding) {
    throw new AppError(
      429,
      'TOO_MANY_PROCESSING_JOBS',
      'Too many documents are currently queued or processing for your account.',
    );
  }
}

export async function createDocumentWithInitialVersion(
  prisma: PrismaClient,
  config: UploadAdmissionConfig,
  input: {
    userId: string;
    stagedFilePath: string;
    originalName: string;
    title?: string;
  },
): Promise<{ document: DocumentDetailDto; version: DocumentVersionDto }> {
  const sanitizedFilename = sanitizeOriginalFilename(input.originalName);
  const title = deriveTitle(input.title, sanitizedFilename);
  const { fileSize, contentHash } = await validateAndHashPdfFile(
    input.stagedFilePath,
    config.maxUploadBytes,
  );

  const documentId = randomUUID();
  const versionId = randomUUID();
  const storageKey = buildVersionStorageKey(input.userId, documentId, versionId);
  await persistStagedUpload(config, input.stagedFilePath, storageKey);

  try {
    const created = await prisma.$transaction(async (tx) => {
      await assertAdmissionCapacity(tx, input.userId, config);

      const doc = await tx.document.create({
        data: {
          id: documentId,
          userId: input.userId,
          title,
          originalFilename: sanitizedFilename,
          mimeType: 'application/pdf',
          fileSize,
          status: 'ACTIVE',
          activeVersionId: null,
        },
      });

      const version = await tx.documentVersion.create({
        data: {
          id: versionId,
          documentId: doc.id,
          versionNumber: 1,
          originalFilename: sanitizedFilename,
          mimeType: 'application/pdf',
          fileSize,
          storageKey,
          contentHash,
          processingStatus: 'PENDING',
        },
      });

      return { doc, version };
    });

    const versionDto = toDocumentVersionDto(created.version);
    const detailDto: DocumentDetailDto = {
      ...toDocumentSummaryDto(created.doc, null, created.version),
      versions: [versionDto],
    };

    return { document: detailDto, version: versionDto };
  } catch (err) {
    await cleanupFailedUpload(config, input.userId, documentId, storageKey);
    throw err;
  }
}

export async function createReplacementVersion(
  prisma: PrismaClient,
  config: UploadAdmissionConfig,
  input: {
    userId: string;
    documentId: string;
    stagedFilePath: string;
    originalName: string;
  },
): Promise<{ document: DocumentDetailDto; version: DocumentVersionDto }> {
  const sanitizedFilename = sanitizeOriginalFilename(input.originalName);
  const { fileSize, contentHash } = await validateAndHashPdfFile(
    input.stagedFilePath,
    config.maxUploadBytes,
  );

  const versionId = randomUUID();
  const storageKey = buildVersionStorageKey(input.userId, input.documentId, versionId);
  await persistStagedUpload(config, input.stagedFilePath, storageKey);

  try {
    const result = await prisma.$transaction(async (tx) => {
      await assertAdmissionCapacity(tx, input.userId, config);

      const lockedDocs = await tx.$queryRaw<
        Array<{
          id: string;
          status: string;
          deleted_at: Date | null;
          active_version_id: string | null;
        }>
      >`
        SELECT id, status::text AS status, deleted_at, active_version_id
        FROM documents
        WHERE id = ${input.documentId}::uuid AND user_id = ${input.userId}::uuid
        FOR UPDATE
      `;

      const lockedDoc = lockedDocs[0];
      if (!lockedDoc || lockedDoc.status === 'DELETED' || lockedDoc.deleted_at !== null) {
        throw notFound('Document not found.');
      }

      const inFlight = await tx.documentVersion.findFirst({
        where: {
          documentId: input.documentId,
          processingStatus: { in: ['PENDING', 'PROCESSING'] },
        },
        select: { id: true },
      });
      if (inFlight) {
        throw conflict(
          'A version of this document is already queued or processing.',
          'VERSION_ALREADY_PROCESSING',
        );
      }

      if (lockedDoc.active_version_id) {
        const activeVer = await tx.documentVersion.findUnique({
          where: { id: lockedDoc.active_version_id },
          select: { contentHash: true },
        });
        if (activeVer && activeVer.contentHash === contentHash) {
          throw conflict(
            'This file is identical to the current active version.',
            'DUPLICATE_VERSION',
          );
        }
      }

      const maxAgg = await tx.documentVersion.aggregate({
        where: { documentId: input.documentId },
        _max: { versionNumber: true },
      });
      const nextVersionNumber = (maxAgg._max.versionNumber ?? 0) + 1;

      await tx.documentVersion.create({
        data: {
          id: versionId,
          documentId: input.documentId,
          versionNumber: nextVersionNumber,
          originalFilename: sanitizedFilename,
          mimeType: 'application/pdf',
          fileSize,
          storageKey,
          contentHash,
          processingStatus: 'PENDING',
        },
      });

      const fullDoc = await tx.document.findUniqueOrThrow({
        where: { id: input.documentId },
        include: {
          activeVersion: true,
          versions: { orderBy: { versionNumber: 'desc' } },
        },
      });

      return fullDoc;
    });

    const latestVersion = result.versions[0] ?? null;
    const versionDtos = result.versions.map(toDocumentVersionDto);
    const createdVersionDto = versionDtos.find((v) => v.id === versionId)!;

    return {
      document: {
        ...toDocumentSummaryDto(result, result.activeVersion, latestVersion),
        versions: versionDtos,
      },
      version: createdVersionDto,
    };
  } catch (err) {
    await cleanupFailedUpload(config, input.userId, input.documentId, storageKey);
    if (
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      (err as { code?: string }).code === 'P2002'
    ) {
      throw conflict('Concurrent version upload conflict. Please retry.', 'CONCURRENT_UPLOAD_CONFLICT');
    }
    throw err;
  }
}

export async function listOwnedDocumentsWithStatus(
  prisma: PrismaClient,
  userId: string,
): Promise<DocumentSummaryDto[]> {
  const docs = await prisma.document.findMany({
    where: {
      userId,
      deletedAt: null,
      status: { not: 'DELETED' },
    },
    include: {
      activeVersion: true,
      versions: {
        orderBy: { versionNumber: 'desc' },
        take: 1,
      },
    },
    orderBy: { updatedAt: 'desc' },
  });

  return docs.map((doc) => toDocumentSummaryDto(doc, doc.activeVersion, doc.versions[0] ?? null));
}

export async function getOwnedDocumentDetail(
  prisma: PrismaClient,
  documentId: string,
  userId: string,
): Promise<DocumentDetailDto> {
  const doc = await prisma.document.findFirst({
    where: {
      id: documentId,
      userId,
      deletedAt: null,
      status: { not: 'DELETED' },
    },
    include: {
      activeVersion: true,
      versions: {
        orderBy: { versionNumber: 'desc' },
      },
    },
  });

  if (!doc) {
    throw notFound('Document not found.');
  }

  return {
    ...toDocumentSummaryDto(doc, doc.activeVersion, doc.versions[0] ?? null),
    versions: doc.versions.map(toDocumentVersionDto),
  };
}

export async function listOwnedDocumentVersions(
  prisma: PrismaClient,
  documentId: string,
  userId: string,
): Promise<DocumentVersionDto[]> {
  const detail = await getOwnedDocumentDetail(prisma, documentId, userId);
  return detail.versions;
}

export async function getOwnedDocumentVersionForDownload(
  prisma: PrismaClient,
  documentId: string,
  versionId: string,
  userId: string,
): Promise<{ storageKey: string; originalFilename: string }> {
  const version = await prisma.documentVersion.findFirst({
    where: {
      id: versionId,
      documentId,
      document: {
        userId,
        deletedAt: null,
        status: { not: 'DELETED' },
      },
    },
    select: {
      storageKey: true,
      originalFilename: true,
    },
  });

  if (!version) {
    throw notFound('Document version not found.');
  }

  return version;
}
