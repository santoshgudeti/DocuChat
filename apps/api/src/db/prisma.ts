import { PrismaClient } from '@prisma/client';
import { env } from '../config/env.js';

export function createPrismaClient(databaseUrl: string = env.DATABASE_URL): PrismaClient {
  return new PrismaClient({
    datasources: {
      db: { url: databaseUrl },
    },
    log: env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
  });
}

export const prisma = createPrismaClient();
