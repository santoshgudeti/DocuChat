import './config/load-env.js';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { prisma } from './db/prisma.js';
import { createServerLifecycle } from './lifecycle.js';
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

const server = app.listen(env.API_PORT, () => {
  console.log(`DocuChat API listening on http://localhost:${env.API_PORT}`);
});

const lifecycle = createServerLifecycle({
  server,
  runReconciliation: () => reconcileStorageAndDeletions(prisma, env.STORAGE_ROOT, storage),
  disconnectDb: () => prisma.$disconnect(),
});

lifecycle.start();

function handleSignal(signal: string): void {
  console.log(`Received ${signal}, shutting down DocuChat API...`);
  void lifecycle.shutdown(signal).then(() => process.exit(0));
}

process.on('SIGINT', () => handleSignal('SIGINT'));
process.on('SIGTERM', () => handleSignal('SIGTERM'));
