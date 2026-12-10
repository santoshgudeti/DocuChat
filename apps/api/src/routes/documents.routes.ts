import { Router, type RequestHandler } from 'express';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import {
  listOwnedDocuments,
  requireOwnedDocument,
  toDocumentSummaryDto,
} from '../services/ownership.service.js';

const idParamSchema = z.object({
  id: z.string().uuid('Invalid document ID.'),
});

export interface DocumentsRouterDeps {
  prisma: PrismaClient;
  requireAuth: RequestHandler;
}

/**
 * Read-only ownership-scoped document endpoints for Phase 2 authorization enforcement.
 * Upload, storage, extraction, and deletion arrive in later phases.
 */
export function createDocumentsRouter(deps: DocumentsRouterDeps): Router {
  const router = Router();
  router.use(deps.requireAuth);

  router.get('/', async (req, res) => {
    const documents = await listOwnedDocuments(deps.prisma, req.auth!.user.id);
    res.status(200).json({ documents });
  });

  router.get('/:id', async (req, res) => {
    const { id } = idParamSchema.parse(req.params);
    const doc = await requireOwnedDocument(deps.prisma, id, req.auth!.user.id);
    res.status(200).json({ document: toDocumentSummaryDto(doc) });
  });

  return router;
}
