import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express, type RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import type { PrismaClient } from '@prisma/client';
import type { HealthStatus } from '@docuchat/shared';
import type { AppEnv } from './config/env.js';
import { createRequireAuth } from './middleware/auth.middleware.js';
import { createCsrfMiddleware } from './middleware/csrf.middleware.js';
import { errorHandler } from './middleware/error.middleware.js';
import { createAuthRouter } from './routes/auth.routes.js';
import { createConversationsRouter } from './routes/conversations.routes.js';
import { createDocumentsRouter } from './routes/documents.routes.js';
import {
  GeminiEmbeddingProvider,
  type QueryEmbeddingProvider,
} from './services/ingestion/embedding.service.js';
import {
  GeminiAnswerGenerator,
  type AnswerGenerator,
} from './services/rag/answer-generator.service.js';
import type { StorageBackend } from './services/storage/local-storage.service.js';
import { createConfiguredStorageBackend } from './services/storage/storage-factory.js';

export interface RateLimitOptions {
  enabled?: boolean;
  windowMs?: number;
  registerMax?: number;
  loginMax?: number;
  uploadMax?: number;
  chatMax?: number;
}

export interface CreateAppOptions {
  prisma: PrismaClient;
  env: AppEnv;
  rateLimit?: RateLimitOptions;
  storage?: StorageBackend;
  embeddingProvider?: QueryEmbeddingProvider;
  answerGenerator?: AnswerGenerator;
  onDocumentQueued?: () => void;
}

const noopMiddleware: RequestHandler = (_req, _res, next) => next();

function createEndpointLimiter(windowMs: number, max: number, message: string): RequestHandler {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: {
        code: 'RATE_LIMITED',
        message,
      },
    },
  });
}

export function createApp({
  prisma,
  env,
  rateLimit: rateLimitOptions,
  storage: customStorage,
  embeddingProvider: customEmbeddingProvider,
  answerGenerator: customAnswerGenerator,
  onDocumentQueued,
}: CreateAppOptions): Express {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY);
  app.use(helmet());
  app.use(
    cors({
      origin: env.WEB_ORIGIN,
      credentials: true,
      allowedHeaders: ['Content-Type', 'X-CSRF-Protection'],
    }),
  );
  app.use(cookieParser());
  app.use(express.json({ limit: '1mb' }));
  app.use(
    createCsrfMiddleware({
      allowedOrigin: env.WEB_ORIGIN,
    }),
  );

  const rateLimitEnabled = rateLimitOptions?.enabled ?? true;
  const windowMs = rateLimitOptions?.windowMs ?? 15 * 60 * 1000;
  const registerMax = rateLimitOptions?.registerMax ?? 10;
  const loginMax = rateLimitOptions?.loginMax ?? 20;
  const uploadMax = rateLimitOptions?.uploadMax ?? 30;
  const chatMax = rateLimitOptions?.chatMax ?? 60;

  const registerRateLimiter = rateLimitEnabled
    ? createEndpointLimiter(
        windowMs,
        registerMax,
        'Too many registration attempts. Please try again later.',
      )
    : noopMiddleware;

  const loginRateLimiter = rateLimitEnabled
    ? createEndpointLimiter(
        windowMs,
        loginMax,
        'Too many login attempts. Please try again later.',
      )
    : noopMiddleware;

  const uploadRateLimiter = rateLimitEnabled
    ? createEndpointLimiter(
        windowMs,
        uploadMax,
        'Too many upload requests. Please try again later.',
      )
    : noopMiddleware;

  const chatRateLimiter = rateLimitEnabled
    ? createEndpointLimiter(
        windowMs,
        chatMax,
        'Too many chat requests. Please try again later.',
      )
    : noopMiddleware;

  const requireAuth = createRequireAuth(prisma, {
    cookieName: env.SESSION_COOKIE_NAME,
    sessionSecret: env.SESSION_TOKEN_SECRET,
    nodeEnv: env.NODE_ENV,
  });

  const storage = customStorage ?? createConfiguredStorageBackend(env).storage;
  const embeddingProvider =
    customEmbeddingProvider ??
    new GeminiEmbeddingProvider({
      apiKey: env.GEMINI_API_KEY,
      model: env.GEMINI_EMBEDDING_MODEL,
      dimensions: env.GEMINI_EMBEDDING_DIMENSIONS,
      batchSize: env.GEMINI_EMBEDDING_BATCH_SIZE,
      requestTimeoutMs: env.GEMINI_REQUEST_TIMEOUT_MS,
    });
  const answerGenerator =
    customAnswerGenerator ??
    new GeminiAnswerGenerator({
      apiKey: env.GEMINI_API_KEY,
      model: env.GEMINI_GENERATION_MODEL,
      requestTimeoutMs: env.GEMINI_GENERATION_TIMEOUT_MS,
    });

  app.get('/health', async (_req, res) => {
    let database: 'ok' | 'error' = 'ok';
    try {
      await prisma.$queryRaw`SELECT 1`;
    } catch {
      database = 'error';
    }

    const payload: HealthStatus = {
      status: 'ok',
      service: 'docuchat-api',
      timestamp: new Date().toISOString(),
      database,
    };

    res.status(database === 'ok' ? 200 : 503).json(payload);
  });

  const noStorePrivateResponses: RequestHandler = (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  };

  app.use(
    '/auth',
    noStorePrivateResponses,
    createAuthRouter({
      prisma,
      requireAuth,
      registerRateLimiter,
      loginRateLimiter,
      cookieName: env.SESSION_COOKIE_NAME,
      sessionSecret: env.SESSION_TOKEN_SECRET,
      sessionTtlHours: env.SESSION_TTL_HOURS,
      nodeEnv: env.NODE_ENV,
    }),
  );

  app.use(
    '/documents',
    noStorePrivateResponses,
    createDocumentsRouter({
      prisma,
      requireAuth,
      uploadRateLimiter,
      storage,
      storageRoot: env.STORAGE_ROOT,
      maxUploadBytes: env.MAX_UPLOAD_BYTES,
      maxGlobalQueued: env.INGEST_MAX_GLOBAL_QUEUED,
      maxUserOutstanding: env.INGEST_MAX_USER_OUTSTANDING,
      onDocumentQueued,
    }),
  );

  app.use(
    '/conversations',
    noStorePrivateResponses,
    createConversationsRouter({
      prisma,
      requireAuth,
      chatRateLimiter,
      embeddingProvider,
      answerGenerator,
      topK: env.RAG_TOP_K,
      minSimilarity: env.RAG_MIN_SIMILARITY,
      maxContextChars: env.RAG_MAX_CONTEXT_CHARS,
      maxHistoryMessages: env.RAG_MAX_HISTORY_MESSAGES,
    }),
  );

  app.use((_req, res) => {
    res.status(404).json({
      error: {
        code: 'NOT_FOUND',
        message: 'Route not found.',
      },
    });
  });

  app.use(errorHandler);

  return app;
}
