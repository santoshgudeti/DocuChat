import './config/load-env.js';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { prisma } from './db/prisma.js';
import { reconcileStorageAndDeletions } from './services/reconciliation.service.js';
import {
  createLocalStorageBackend,
  ensureStorageDirectories,
} from './services/storage/local-storage.service.js';

const storage = createLocalStorageBackend(env.STORAGE_ROOT);

await ensureStorageDirectories(env.STORAGE_ROOT);

const app = createApp({
  prisma,
  env,
  storage,
  rateLimit: { enabled: env.NODE_ENV !== 'test' },
});

const RECONCILE_INTERVAL_MS = 5 * 60 * 1000;

async function runReconciliationSafely(): Promise<void> {
  try {
    await reconcileStorageAndDeletions(prisma, env.STORAGE_ROOT, storage);
  } catch (err) {
    const safeMsg = err instanceof Error ? err.message : 'Unknown reconciliation error';
    console.error('Storage reconciliation error:', safeMsg);
  }
}

void runReconciliationSafely();
const reconcileTimer = setInterval(() => {
  void runReconciliationSafely();
}, RECONCILE_INTERVAL_MS);
reconcileTimer.unref();

const server = app.listen(env.API_PORT, () => {
  console.log(`DocuChat API listening on http://localhost:${env.API_PORT}`);
});

async function shutdown(signal: string): Promise<void> {
  console.log(`Received ${signal}, shutting down DocuChat API...`);
  clearInterval(reconcileTimer);
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
