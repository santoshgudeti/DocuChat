import { Prisma, type Conversation, type Message, type MessageSource, type PrismaClient } from '@prisma/client';
import type {
  AskQuestionResponse,
  ConversationDetailDto,
  ConversationSummaryDto,
  MessageDto,
  MessageSourceDto,
} from '@docuchat/shared';
import { AppError, badRequest, notFound } from '../../utils/errors.js';
import { EmbeddingError, type QueryEmbeddingProvider } from '../ingestion/embedding.service.js';
import { requireOwnedConversation } from '../ownership.service.js';
import {
  GenerationError,
  INSUFFICIENT_EVIDENCE_ANSWER,
  type AnswerGenerator,
  type ConversationHistoryTurn,
} from './answer-generator.service.js';
import {
  MAX_RAG_QUERY_CHARS,
  retrieveRelevantChunks,
  type RetrievedChunkSource,
} from './retrieval.service.js';

export const DEFAULT_CONVERSATION_TITLE = 'New Conversation';
export const DEFAULT_MAX_HISTORY_MESSAGES = 6;

export interface ChatServiceDeps {
  prisma: PrismaClient;
  embeddingProvider: QueryEmbeddingProvider;
  answerGenerator: AnswerGenerator;
  topK?: number;
  minSimilarity?: number;
  maxContextChars?: number;
  maxHistoryMessages?: number;
}

export function toMessageSourceDto(source: MessageSource): MessageSourceDto {
  return {
    id: source.id,
    documentChunkId: source.documentChunkId,
    documentId: source.documentId,
    documentVersionId: source.documentVersionId,
    documentTitle: source.documentTitle,
    pageStart: source.pageStart,
    pageEnd: source.pageEnd,
    quoteSnippet: source.quoteSnippet,
    similarityScore: source.similarityScore,
    rank: source.rank,
  };
}

export function toMessageDto(
  message: Message & { sources?: MessageSource[] },
): MessageDto {
  return {
    id: message.id,
    conversationId: message.conversationId,
    role: message.role,
    content: message.content,
    hasDeletedSources: message.hasDeletedSources,
    createdAt: message.createdAt.toISOString(),
    sources: (message.sources ?? []).map(toMessageSourceDto),
  };
}

export function toConversationSummaryDto(
  conversation: Conversation,
  messageCount?: number,
): ConversationSummaryDto {
  return {
    id: conversation.id,
    title: conversation.title,
    createdAt: conversation.createdAt.toISOString(),
    updatedAt: conversation.updatedAt.toISOString(),
    ...(messageCount !== undefined ? { messageCount } : {}),
  };
}

function mapAiProviderError(err: unknown): AppError {
  if (err instanceof AppError) {
    return err;
  }

  if (err instanceof GenerationError) {
    switch (err.code) {
      case 'GENERATION_TIMEOUT':
        return new AppError(
          504,
          'AI_PROVIDER_TIMEOUT',
          'The AI assistant timed out while generating a response. Please try again.',
        );
      case 'GENERATION_RATE_LIMITED':
        return new AppError(
          503,
          'AI_PROVIDER_RATE_LIMITED',
          'The AI service is temporarily rate-limited. Please try again shortly.',
        );
      case 'GENERATION_INVALID_RESPONSE':
        return new AppError(
          502,
          'AI_INVALID_RESPONSE',
          'The AI assistant returned an unexpected response format. Please try again.',
        );
      default:
        return new AppError(
          503,
          'AI_PROVIDER_UNAVAILABLE',
          'The AI assistant service is currently unavailable. Please try again later.',
        );
    }
  }

  if (err instanceof EmbeddingError) {
    switch (err.code) {
      case 'EMBEDDING_TIMEOUT':
        return new AppError(
          504,
          'AI_PROVIDER_TIMEOUT',
          'The AI embedding service timed out while processing your question. Please try again.',
        );
      case 'EMBEDDING_RATE_LIMITED':
        return new AppError(
          503,
          'AI_PROVIDER_RATE_LIMITED',
          'The AI embedding service is temporarily rate-limited. Please try again shortly.',
        );
      default:
        return new AppError(
          503,
          'AI_PROVIDER_UNAVAILABLE',
          'The AI embedding service is currently unavailable. Please try again later.',
        );
    }
  }

  return new AppError(
    503,
    'AI_PROVIDER_UNAVAILABLE',
    'Unable to process chat request right now. Please try again later.',
  );
}

function normalizeCitationLabel(rawLabel: string): string {
  return rawLabel.trim().replace(/^\[|\]$/g, '').toUpperCase();
}

function mapAcceptedCitations(
  citedLabels: ReadonlyArray<string>,
  sourcesByLabel: ReadonlyMap<string, RetrievedChunkSource>,
): RetrievedChunkSource[] {
  const accepted: RetrievedChunkSource[] = [];
  const seenLabels = new Set<string>();

  for (const rawLabel of citedLabels) {
    const normalized = normalizeCitationLabel(rawLabel);
    if (!normalized || seenLabels.has(normalized)) {
      continue;
    }

    const matched = sourcesByLabel.get(normalized);
    if (!matched) {
      // Discard unknown or hallucinated citation labels.
      continue;
    }

    seenLabels.add(normalized);
    accepted.push(matched);
  }

  return accepted;
}

export async function listOwnedConversations(
  prisma: PrismaClient,
  userId: string,
): Promise<ConversationSummaryDto[]> {
  const conversations = await prisma.conversation.findMany({
    where: { userId },
    include: {
      _count: { select: { messages: true } },
    },
    orderBy: { updatedAt: 'desc' },
  });

  return conversations.map((c) => toConversationSummaryDto(c, c._count.messages));
}

export async function createOwnedConversation(
  prisma: PrismaClient,
  userId: string,
  title?: string,
): Promise<ConversationSummaryDto> {
  const cleanTitle = title?.trim();
  const finalTitle = cleanTitle && cleanTitle.length > 0 ? cleanTitle.slice(0, 200) : DEFAULT_CONVERSATION_TITLE;

  const created = await prisma.conversation.create({
    data: {
      userId,
      title: finalTitle,
    },
  });

  return toConversationSummaryDto(created, 0);
}

export async function getOwnedConversationDetail(
  prisma: PrismaClient,
  conversationId: string,
  userId: string,
): Promise<ConversationDetailDto> {
  const conversation = await requireOwnedConversation(prisma, conversationId, userId);

  const messages = await prisma.message.findMany({
    where: { conversationId: conversation.id },
    include: {
      sources: {
        orderBy: { rank: 'asc' },
      },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });

  return {
    ...toConversationSummaryDto(conversation, messages.length),
    messages: messages.map(toMessageDto),
  };
}

export async function deleteOwnedConversation(
  prisma: PrismaClient,
  conversationId: string,
  userId: string,
): Promise<{ deleted: true; id: string }> {
  const deleted = await prisma.conversation.deleteMany({
    where: {
      id: conversationId,
      userId,
    },
  });

  if (deleted.count === 0) {
    throw notFound('Conversation not found.');
  }

  return { deleted: true, id: conversationId };
}

export async function askConversationQuestion(
  deps: ChatServiceDeps,
  input: {
    userId: string;
    conversationId: string;
    content: string;
    documentIds?: ReadonlyArray<string>;
    signal?: AbortSignal;
  },
): Promise<AskQuestionResponse> {
  const question = typeof input.content === 'string' ? input.content.trim() : '';
  if (question.length === 0 || question.length > MAX_RAG_QUERY_CHARS) {
    throw badRequest(
      `Message content must be between 1 and ${MAX_RAG_QUERY_CHARS} characters.`,
      undefined,
      'INVALID_MESSAGE',
    );
  }

  const conversation = await requireOwnedConversation(
    deps.prisma,
    input.conversationId,
    input.userId,
  );

  const historyLimit = deps.maxHistoryMessages ?? DEFAULT_MAX_HISTORY_MESSAGES;
  let history: ConversationHistoryTurn[] = [];
  if (historyLimit > 0) {
    const recent = await deps.prisma.message.findMany({
      where: {
        conversationId: conversation.id,
        role: { in: ['USER', 'ASSISTANT'] },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: historyLimit,
      select: { role: true, content: true },
    });

    history = recent
      .reverse()
      .map((msg) => ({
        role: msg.role === 'ASSISTANT' ? 'ASSISTANT' : 'USER',
        content: msg.content,
      }));
  }

  let retrieval;
  try {
    retrieval = await retrieveRelevantChunks(
      {
        prisma: deps.prisma,
        embeddingProvider: deps.embeddingProvider,
        defaultTopK: deps.topK,
        defaultMinSimilarity: deps.minSimilarity,
        defaultMaxContextChars: deps.maxContextChars,
      },
      {
        userId: input.userId,
        query: question,
        documentIds: input.documentIds,
        signal: input.signal,
      },
    );
  } catch (err) {
    throw mapAiProviderError(err);
  }

  let assistantContent: string;
  let insufficientEvidence: boolean;
  let acceptedSources: RetrievedChunkSource[] = [];

  if (retrieval.insufficientEvidence || retrieval.sources.length === 0) {
    assistantContent = INSUFFICIENT_EVIDENCE_ANSWER;
    insufficientEvidence = true;
  } else {
    const sourcesByLabel = new Map<string, RetrievedChunkSource>();
    const promptSources = retrieval.sources.map((src, idx) => {
      const label = `S${idx + 1}`;
      sourcesByLabel.set(label, src);
      return {
        label,
        documentTitle: src.documentTitle,
        pageStart: src.pageStart,
        pageEnd: src.pageEnd,
        content: src.content,
      };
    });

    let generated;
    try {
      generated = await deps.answerGenerator.generateAnswer({
        question,
        sources: promptSources,
        history,
        signal: input.signal,
      });
    } catch (err) {
      throw mapAiProviderError(err);
    }

    if (generated.insufficientEvidence) {
      insufficientEvidence = true;
      assistantContent = INSUFFICIENT_EVIDENCE_ANSWER;
      acceptedSources = [];
    } else {
      acceptedSources = mapAcceptedCitations(generated.citedLabels, sourcesByLabel);
      if (acceptedSources.length === 0) {
        // Never return or persist a non-abstaining answer without at least one verified backend citation.
        insufficientEvidence = true;
        assistantContent = INSUFFICIENT_EVIDENCE_ANSWER;
      } else {
        insufficientEvidence = false;
        assistantContent = generated.answer;
      }
    }
  }

  // Persist user message, assistant message, and verified backend citations atomically.
  // Acquire FOR SHARE on candidate documents in deterministic UUID order BEFORE locking
  // the conversation row, matching deletion/promotion lock ordering (documents -> conversations/messages)
  // and blocking any concurrent deletion (FOR UPDATE) or non-key status/deleted_at UPDATE
  // without blocking concurrent chat readers.
  const persisted = await deps.prisma.$transaction(async (tx) => {
    let lockedActiveDocMap = new Map<string, { status: string; deleted_at: Date | null }>();
    if (acceptedSources.length > 0) {
      const candidateDocIds = Array.from(
        new Set(acceptedSources.map((src) => src.documentId)),
      ).sort();
      const docRows = await tx.$queryRaw<
        Array<{ id: string; status: string; deleted_at: Date | null }>
      >`
        SELECT id, status::text AS status, deleted_at
        FROM documents
        WHERE id IN (${Prisma.join(candidateDocIds.map((id) => Prisma.sql`${id}::uuid`))})
          AND user_id = ${input.userId}::uuid
        ORDER BY id ASC
        FOR SHARE
      `;
      lockedActiveDocMap = new Map(
        docRows.map((row) => [row.id, { status: row.status, deleted_at: row.deleted_at }]),
      );
    }

    const lockedConv = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM conversations
      WHERE id = ${conversation.id}::uuid
        AND user_id = ${input.userId}::uuid
      FOR UPDATE
    `;

    if (!lockedConv[0]) {
      throw notFound('Conversation not found.');
    }

    let survivingSources = acceptedSources;
    let hasDeletedSources = false;
    let finalAssistantContent = assistantContent;
    let finalInsufficientEvidence = insufficientEvidence;

    if (acceptedSources.length > 0) {
      const candidateChunkIds = Array.from(new Set(acceptedSources.map((src) => src.chunkId)));
      const validChunks = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT dc.id
        FROM document_chunks dc
        INNER JOIN document_versions dv ON dv.id = dc.document_version_id
        INNER JOIN documents d ON d.id = dv.document_id
        WHERE dc.id IN (${Prisma.join(candidateChunkIds.map((id) => Prisma.sql`${id}::uuid`))})
          AND d.user_id = ${input.userId}::uuid
          AND d.status = 'ACTIVE'
          AND d.deleted_at IS NULL
          AND dv.id = d.active_version_id
          AND dv.processing_status = 'READY'
      `;

      const validIds = new Set(validChunks.map((c) => c.id));
      const droppedSources = acceptedSources.filter((src) => !validIds.has(src.chunkId));
      survivingSources = acceptedSources.filter((src) => validIds.has(src.chunkId));

      hasDeletedSources = droppedSources.some((src) => {
        const docState = lockedActiveDocMap.get(src.documentId);
        return !docState || docState.status !== 'ACTIVE' || docState.deleted_at !== null;
      });

      if (survivingSources.length === 0 && !hasDeletedSources) {
        finalInsufficientEvidence = true;
        finalAssistantContent = INSUFFICIENT_EVIDENCE_ANSWER;
      }
    }

    const userTimestamp = new Date();
    const assistantTimestamp = new Date(userTimestamp.getTime() + 1);

    const userMsg = await tx.message.create({
      data: {
        conversationId: conversation.id,
        role: 'USER',
        content: question,
        createdAt: userTimestamp,
      },
      include: { sources: true },
    });

    const assistantMsg = await tx.message.create({
      data: {
        conversationId: conversation.id,
        role: 'ASSISTANT',
        content: finalAssistantContent,
        hasDeletedSources,
        createdAt: assistantTimestamp,
        ...(survivingSources.length > 0
          ? {
              sources: {
                create: survivingSources.map((src, idx) => ({
                  documentChunkId: src.chunkId,
                  documentId: src.documentId,
                  documentVersionId: src.documentVersionId,
                  documentTitle: src.documentTitle,
                  pageStart: src.pageStart,
                  pageEnd: src.pageEnd,
                  quoteSnippet: src.quoteSnippet,
                  similarityScore: src.similarityScore,
                  rank: idx + 1,
                })),
              },
            }
          : {}),
      },
      include: {
        sources: {
          orderBy: { rank: 'asc' },
        },
      },
    });

    await tx.conversation.update({
      where: { id: conversation.id },
      data: { updatedAt: assistantTimestamp },
    });

    return { userMsg, assistantMsg, finalInsufficientEvidence };
  });

  return {
    userMessage: toMessageDto(persisted.userMsg),
    assistantMessage: toMessageDto(persisted.assistantMsg),
    insufficientEvidence: persisted.finalInsufficientEvidence,
  };
}
