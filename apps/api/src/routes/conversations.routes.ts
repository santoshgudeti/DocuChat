import type { PrismaClient } from '@prisma/client';
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import type { QueryEmbeddingProvider } from '../services/ingestion/embedding.service.js';
import type { AnswerGenerator } from '../services/rag/answer-generator.service.js';
import {
  askConversationQuestion,
  createOwnedConversation,
  deleteOwnedConversation,
  getOwnedConversationDetail,
  listOwnedConversations,
} from '../services/rag/chat.service.js';
import { MAX_RAG_QUERY_CHARS } from '../services/rag/retrieval.service.js';

const conversationIdParamSchema = z.object({
  id: z.string().uuid('Invalid conversation ID.'),
});

const createConversationBodySchema = z.object({
  title: z.string().trim().min(1, 'Title cannot be empty.').max(200).optional(),
});

const askMessageBodySchema = z.object({
  content: z
    .string()
    .trim()
    .min(1, 'Message content cannot be empty.')
    .max(MAX_RAG_QUERY_CHARS, `Message must not exceed ${MAX_RAG_QUERY_CHARS} characters.`),
  documentIds: z.array(z.string().uuid('Invalid document ID.')).max(25).optional(),
});

export interface ConversationsRouterDeps {
  prisma: PrismaClient;
  requireAuth: RequestHandler;
  chatRateLimiter: RequestHandler;
  embeddingProvider: QueryEmbeddingProvider;
  answerGenerator: AnswerGenerator;
  topK: number;
  minSimilarity: number;
  maxContextChars: number;
  maxHistoryMessages: number;
}

export function createConversationsRouter(deps: ConversationsRouterDeps): Router {
  const router = Router();
  router.use(deps.requireAuth);

  router.get('/', async (req, res) => {
    const conversations = await listOwnedConversations(deps.prisma, req.auth!.user.id);
    res.status(200).json({ conversations });
  });

  router.post('/', async (req, res) => {
    const body = createConversationBodySchema.parse(req.body ?? {});
    const conversation = await createOwnedConversation(deps.prisma, req.auth!.user.id, body.title);
    res.status(201).json({ conversation });
  });

  router.get('/:id', async (req, res) => {
    const { id } = conversationIdParamSchema.parse(req.params);
    const conversation = await getOwnedConversationDetail(deps.prisma, id, req.auth!.user.id);
    res.status(200).json({ conversation });
  });

  router.delete('/:id', async (req, res) => {
    const { id } = conversationIdParamSchema.parse(req.params);
    const result = await deleteOwnedConversation(deps.prisma, id, req.auth!.user.id);
    res.status(200).json(result);
  });

  router.post('/:id/messages', deps.chatRateLimiter, async (req, res) => {
    const { id } = conversationIdParamSchema.parse(req.params);
    const body = askMessageBodySchema.parse(req.body ?? {});

    const response = await askConversationQuestion(
      {
        prisma: deps.prisma,
        embeddingProvider: deps.embeddingProvider,
        answerGenerator: deps.answerGenerator,
        topK: deps.topK,
        minSimilarity: deps.minSimilarity,
        maxContextChars: deps.maxContextChars,
        maxHistoryMessages: deps.maxHistoryMessages,
      },
      {
        userId: req.auth!.user.id,
        conversationId: id,
        content: body.content,
        documentIds: body.documentIds,
      },
    );

    res.status(201).json(response);
  });

  return router;
}
