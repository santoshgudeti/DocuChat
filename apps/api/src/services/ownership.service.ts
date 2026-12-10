import type { Document, Conversation, PrismaClient } from '@prisma/client';
import type { DocumentSummaryDto } from '@docuchat/shared';
import { notFound } from '../utils/errors.js';

/**
 * Verifies ownership of an already-loaded record without leaking cross-tenant existence.
 */
export function assertOwnership(ownerId: string, authenticatedUserId: string, resourceName = 'Resource'): void {
  if (ownerId !== authenticatedUserId) {
    throw notFound(`${resourceName} not found.`);
  }
}

export function toDocumentSummaryDto(doc: Document): DocumentSummaryDto {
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
  };
}

/**
 * Fetches all non-deleted documents belonging strictly to the authenticated user.
 */
export async function listOwnedDocuments(
  prisma: PrismaClient,
  authenticatedUserId: string,
): Promise<DocumentSummaryDto[]> {
  const docs = await prisma.document.findMany({
    where: {
      userId: authenticatedUserId,
      deletedAt: null,
      status: { not: 'DELETED' },
    },
    orderBy: { updatedAt: 'desc' },
  });

  return docs.map(toDocumentSummaryDto);
}

/**
 * Fetches a single document only if it belongs to the authenticated user and is not deleted.
 * Returns 404 for both missing and cross-user records to prevent existence leakage.
 */
export async function requireOwnedDocument(
  prisma: PrismaClient,
  documentId: string,
  authenticatedUserId: string,
): Promise<Document> {
  const doc = await prisma.document.findFirst({
    where: {
      id: documentId,
      userId: authenticatedUserId,
      deletedAt: null,
      status: { not: 'DELETED' },
    },
  });

  if (!doc) {
    throw notFound('Document not found.');
  }

  return doc;
}

/**
 * Fetches a conversation only if it belongs to the authenticated user.
 * Returns 404 for both missing and cross-user records to prevent existence leakage.
 */
export async function requireOwnedConversation(
  prisma: PrismaClient,
  conversationId: string,
  authenticatedUserId: string,
): Promise<Conversation> {
  const conversation = await prisma.conversation.findFirst({
    where: {
      id: conversationId,
      userId: authenticatedUserId,
    },
  });

  if (!conversation) {
    throw notFound('Conversation not found.');
  }

  return conversation;
}
