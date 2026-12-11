import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { Router, type Request, type RequestHandler } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { deleteOwnedDocument } from '../services/deletion.service.js';
import {
  createDocumentWithInitialVersion,
  createReplacementVersion,
  getOwnedDocumentDetail,
  getOwnedDocumentVersionForDownload,
  listOwnedDocumentVersions,
  listOwnedDocumentsWithStatus,
} from '../services/documents.service.js';
import {
  TEMP_DIR_NAME,
  resolveStoragePath,
  safeUnlinkPath,
  sanitizeOriginalFilename,
  type StorageBackend,
} from '../services/storage/local-storage.service.js';
import { badRequest } from '../utils/errors.js';

const docIdParamSchema = z.object({
  id: z.string().uuid('Invalid document ID.'),
});

const versionParamsSchema = z.object({
  id: z.string().uuid('Invalid document ID.'),
  versionId: z.string().uuid('Invalid version ID.'),
});

const uploadBodySchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
});

export interface DocumentsRouterDeps {
  prisma: PrismaClient;
  requireAuth: RequestHandler;
  uploadRateLimiter: RequestHandler;
  storage: StorageBackend;
  storageRoot: string;
  maxUploadBytes: number;
  maxGlobalQueued: number;
  maxUserOutstanding: number;
  onDocumentQueued?: () => void;
}

export function createDocumentsRouter(deps: DocumentsRouterDeps): Router {
  const router = Router();
  router.use(deps.requireAuth);

  const tmpDir = path.join(path.resolve(deps.storageRoot), TEMP_DIR_NAME);
  const stagedFilesByRequest = new WeakMap<Request, Set<string>>();

  function trackStagedFile(req: Request, filePath: string): void {
    let files = stagedFilesByRequest.get(req);
    if (!files) {
      files = new Set<string>();
      stagedFilesByRequest.set(req, files);
    }
    files.add(filePath);
  }

  async function cleanupTrackedStagedFiles(req: Request): Promise<void> {
    const files = stagedFilesByRequest.get(req);
    if (!files) return;
    stagedFilesByRequest.delete(req);
    for (const filePath of files) {
      await safeUnlinkPath(filePath).catch(() => undefined);
    }
  }

  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => {
        fs.mkdir(tmpDir, { recursive: true, mode: 0o700 })
          .then(() => cb(null, tmpDir))
          .catch((err) => cb(err as Error, tmpDir));
      },
      filename: (req, _file, cb) => {
        const filename = `${randomUUID()}.tmp`;
        trackStagedFile(req, path.join(tmpDir, filename));
        cb(null, filename);
      },
    }),
    limits: {
      fileSize: deps.maxUploadBytes,
      files: 1,
      fields: 5,
    },
  });

  const singlePdfUpload: RequestHandler = (req, res, next) => {
    upload.single('file')(req, res, (err) => {
      if (err) {
        void cleanupTrackedStagedFiles(req).finally(() => next(err));
        return;
      }
      next();
    });
  };

  const admissionConfig = {
    storage: deps.storage,
    storageRoot: deps.storageRoot,
    maxUploadBytes: deps.maxUploadBytes,
    maxGlobalQueued: deps.maxGlobalQueued,
    maxUserOutstanding: deps.maxUserOutstanding,
  };

  router.post('/', deps.uploadRateLimiter, singlePdfUpload, async (req, res) => {
    const stagedPath = req.file?.path;
    try {
      if (!req.file || !stagedPath) {
        throw badRequest('A PDF file upload is required.', undefined, 'FILE_REQUIRED');
      }

      const body = uploadBodySchema.parse(req.body ?? {});
      const created = await createDocumentWithInitialVersion(deps.prisma, admissionConfig, {
        userId: req.auth!.user.id,
        stagedFilePath: stagedPath,
        originalName: req.file.originalname,
        title: body.title,
      });

      console.info(
        `[ingest] queued versionId=${created.version.id} documentId=${created.document.id}`,
      );
      deps.onDocumentQueued?.();
      res.status(201).json(created);
    } finally {
      await cleanupTrackedStagedFiles(req);
      if (stagedPath) {
        await safeUnlinkPath(stagedPath).catch(() => undefined);
      }
    }
  });

  router.get('/', async (req, res) => {
    const documents = await listOwnedDocumentsWithStatus(deps.prisma, req.auth!.user.id);
    res.status(200).json({ documents });
  });

  router.get('/:id', async (req, res) => {
    const { id } = docIdParamSchema.parse(req.params);
    const document = await getOwnedDocumentDetail(deps.prisma, id, req.auth!.user.id);
    res.status(200).json({ document });
  });

  router.get('/:id/versions', async (req, res) => {
    const { id } = docIdParamSchema.parse(req.params);
    const versions = await listOwnedDocumentVersions(deps.prisma, id, req.auth!.user.id);
    res.status(200).json({ versions });
  });

  router.post('/:id/versions', deps.uploadRateLimiter, singlePdfUpload, async (req, res) => {
    const stagedPath = req.file?.path;
    try {
      const { id } = docIdParamSchema.parse(req.params);
      if (!req.file || !stagedPath) {
        throw badRequest('A PDF file upload is required.', undefined, 'FILE_REQUIRED');
      }

      const result = await createReplacementVersion(deps.prisma, admissionConfig, {
        userId: req.auth!.user.id,
        documentId: id,
        stagedFilePath: stagedPath,
        originalName: req.file.originalname,
      });

      console.info(
        `[ingest] queued replacement versionId=${result.version.id} documentId=${result.document.id}`,
      );
      deps.onDocumentQueued?.();
      res.status(202).json(result);
    } finally {
      await cleanupTrackedStagedFiles(req);
      if (stagedPath) {
        await safeUnlinkPath(stagedPath).catch(() => undefined);
      }
    }
  });

  router.get('/:id/versions/:versionId/file', async (req, res) => {
    const { id, versionId } = versionParamsSchema.parse(req.params);
    const version = await getOwnedDocumentVersionForDownload(
      deps.prisma,
      id,
      versionId,
      req.auth!.user.id,
    );

    const safeDownloadName = sanitizeOriginalFilename(version.originalFilename);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `attachment; filename="${safeDownloadName}"`);
    res.setHeader('Cache-Control', 'private, no-store');

    if (deps.storage.readStorageKeyBytes) {
      const fileBytes = await deps.storage.readStorageKeyBytes(version.storageKey);
      res.setHeader('Content-Length', String(fileBytes.byteLength));
      res.status(200).send(Buffer.from(fileBytes));
      return;
    }

    const filePath = resolveStoragePath(deps.storageRoot, version.storageKey);
    await fs.access(filePath);
    res.sendFile(filePath);
  });

  router.delete('/:id', async (req, res) => {
    const { id } = docIdParamSchema.parse(req.params);
    const result = await deleteOwnedDocument(deps.prisma, deps.storage, id, req.auth!.user.id);
    res.status(200).json(result);
  });

  return router;
}
