import './config/load-env.js';
import { createApp } from './app.js';
import { DEFAULT_API_HOST, env, resolveApiListenPort } from './config/env.js';
import { prisma } from './db/prisma.js';
import { createServerLifecycle } from './lifecycle.js';
import { GeminiEmbeddingProvider } from './services/ingestion/embedding.service.js';
import { createIngestionWorker } from './services/ingestion/ingestion-worker.service.js';
import { GeminiAnswerGenerator } from './services/rag/answer-generator.service.js';
import { reconcileStorageAndDeletions } from './services/reconciliation.service.js';
import { ensureStorageDirectories } from './services/storage/local-storage.service.js';
import { createConfiguredStorageBackend } from './services/storage/storage-factory.js';

import { sanitizeErrorForLog } from './utils/errors.js';

const storageSelection = createConfiguredStorageBackend(env);
const storage = storageSelection.storage;

await ensureStorageDirectories(env.STORAGE_ROOT);

const embeddingProvider = new GeminiEmbeddingProvider({
  apiKey: env.GEMINI_API_KEY,
  model: env.GEMINI_EMBEDDING_MODEL,
  dimensions: env.GEMINI_EMBEDDING_DIMENSIONS,
  batchSize: env.GEMINI_EMBEDDING_BATCH_SIZE,
  requestTimeoutMs: env.GEMINI_REQUEST_TIMEOUT_MS,
});

const ingestionWorker = createIngestionWorker({
  prisma,
  storage,
  embeddingProvider,
  maxUploadBytes: env.MAX_UPLOAD_BYTES,
  maxPages: env.INGEST_MAX_PAGES,
  maxChunks: env.INGEST_MAX_CHUNKS,
  maxExtractedChars: env.INGEST_MAX_EXTRACTED_CHARS,
  jobTimeoutMs: env.INGEST_JOB_TIMEOUT_MS,
  concurrency: env.INGEST_WORKER_CONCURRENCY,
  leaseMs: env.INGEST_LEASE_SECONDS * 1000,
  heartbeatIntervalMs: env.INGEST_HEARTBEAT_INTERVAL_MS,
  pollIntervalMs: env.INGEST_POLL_INTERVAL_MS,
  maxAttempts: env.INGEST_MAX_ATTEMPTS,
});

const answerGenerator = new GeminiAnswerGenerator({
  apiKey: env.GEMINI_API_KEY,
  model: env.GEMINI_GENERATION_MODEL,
  requestTimeoutMs: env.GEMINI_GENERATION_TIMEOUT_MS,
});

const app = createApp({
  prisma,
  env,
  storage,
  embeddingProvider,
  answerGenerator,
  rateLimit: { enabled: env.NODE_ENV !== 'test' },
  onDocumentQueued: () => ingestionWorker.notifyNewJob(),
});

const listenPort = resolveApiListenPort(env);
const server = app.listen(listenPort, DEFAULT_API_HOST, () => {
  console.log(`DocuChat API listening on http://${DEFAULT_API_HOST}:${listenPort}`);
  console.log(
    storageSelection.provider === 'supabase'
      ? `DocuChat storage backend: supabase (bucket: ${storageSelection.bucket})`
      : 'DocuChat storage backend: local',
  );
});

server.on('error', (err) => {
  console.error('DocuChat API server error:', sanitizeErrorForLog(err));
  process.exit(1);
});

const lifecycle = createServerLifecycle({
  server,
  runReconciliation: () => reconcileStorageAndDeletions(prisma, env.STORAGE_ROOT, storage),
  disconnectDb: () => prisma.$disconnect(),
  startWorker: () => ingestionWorker.start(),
  stopWorker: () => ingestionWorker.stop(),
});

lifecycle.start();

function handleSignal(signal: string): void {
  console.log(`Received ${signal}, shutting down DocuChat API...`);
  void lifecycle.shutdown(signal).then(
    () => process.exit(0),
    (err) => {
      console.error('Error during DocuChat API shutdown:', sanitizeErrorForLog(err));
      process.exit(1);
    },
  );
}

process.on('SIGINT', () => handleSignal('SIGINT'));
process.on('SIGTERM', () => handleSignal('SIGTERM'));
