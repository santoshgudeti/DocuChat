import type { Server } from 'node:http';
import { sanitizeErrorForLog } from './utils/errors.js';

export interface ServerLifecycleOptions {
  server: Pick<Server, 'close'>;
  runReconciliation: () => Promise<unknown>;
  disconnectDb: () => Promise<void>;
  startWorker?: () => void;
  stopWorker?: () => Promise<void>;
  reconcileIntervalMs?: number;
  onError?: (message: string) => void;
}

export interface ServerLifecycle {
  triggerReconciliation: () => Promise<boolean>;
  start: () => void;
  shutdown: (signal: string) => Promise<void>;
  isReconciling: () => boolean;
}

/**
 * Coordinates single-flight background storage reconciliation and idempotent graceful shutdown.
 * Guarantees overlapping timer ticks are skipped and active reconciliation finishes before DB disconnect.
 */
export function createServerLifecycle(options: ServerLifecycleOptions): ServerLifecycle {
  const intervalMs = options.reconcileIntervalMs ?? 5 * 60 * 1000;
  const logError = options.onError ?? ((msg: string) => console.error(msg));

  let inFlightReconciliation: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let shutdownPromise: Promise<void> | null = null;
  let stopped = false;

  async function triggerReconciliation(): Promise<boolean> {
    if (stopped || inFlightReconciliation) {
      return false;
    }

    const run = (async () => {
      try {
        await options.runReconciliation();
      } catch (err) {
        logError(`Storage reconciliation error: ${sanitizeErrorForLog(err)}`);
      } finally {
        inFlightReconciliation = null;
      }
    })();

    inFlightReconciliation = run;
    await run;
    return true;
  }

  function start(): void {
    if (stopped || timer) {
      return;
    }
    options.startWorker?.();
    void triggerReconciliation();
    timer = setInterval(() => {
      void triggerReconciliation();
    }, intervalMs);
    timer.unref?.();
  }

  async function shutdown(_signal: string): Promise<void> {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }

    shutdownPromise = (async () => {
      await new Promise<void>((resolve) => {
        options.server.close(() => resolve());
      });

      await Promise.all([
        options.stopWorker
          ? options.stopWorker().catch((err) => {
              logError(`Worker shutdown error: ${sanitizeErrorForLog(err)}`);
            })
          : Promise.resolve(),
        inFlightReconciliation ? inFlightReconciliation.catch(() => undefined) : Promise.resolve(),
      ]);

      await options.disconnectDb();
    })();

    return shutdownPromise;
  }

  return {
    triggerReconciliation,
    start,
    shutdown,
    isReconciling: () => inFlightReconciliation !== null,
  };
}
