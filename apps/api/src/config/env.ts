import './load-env.js';
import { isIP } from 'node:net';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const NAMED_TRUST_PROXIES = new Set(['loopback', 'linklocal', 'uniquelocal']);
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

export type TrustProxySetting = boolean | number | string;

function isValidIpOrCidr(value: string): boolean {
  const slashIndex = value.indexOf('/');
  if (slashIndex === -1) {
    return isIP(value) !== 0;
  }

  const ip = value.slice(0, slashIndex);
  const prefixRaw = value.slice(slashIndex + 1);
  const ipVersion = isIP(ip);
  if (ipVersion === 0 || !/^\d+$/.test(prefixRaw)) {
    return false;
  }

  const prefix = Number(prefixRaw);
  return ipVersion === 4 ? prefix >= 0 && prefix <= 32 : prefix >= 0 && prefix <= 128;
}

export function parseTrustProxyValue(raw: string): TrustProxySetting | null {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'false') {
    return false;
  }
  if (trimmed === 'true') {
    return null;
  }
  if (/^[1-5]$/.test(trimmed)) {
    return Number(trimmed);
  }
  if (NAMED_TRUST_PROXIES.has(trimmed)) {
    return trimmed;
  }
  if (isValidIpOrCidr(trimmed)) {
    return trimmed;
  }
  return null;
}

const trustProxySchema = z
  .string()
  .default('false')
  .transform((val, ctx) => {
    const parsed = parseTrustProxyValue(val);
    if (parsed === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'TRUST_PROXY must be false, a hop count (1-5), loopback/linklocal/uniquelocal, or an explicit IP/CIDR (never true).',
      });
      return z.NEVER;
    }
    return parsed;
  });

const storageRootSchema = z
  .string()
  .trim()
  .min(1)
  .default('./storage')
  .transform((raw) => (isAbsolute(raw) ? resolve(raw) : resolve(projectRoot, raw)));

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  TEST_DATABASE_URL: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_GENERATION_MODEL: z.string().min(1).default('gemini-3.5-flash-lite'),
  GEMINI_EMBEDDING_MODEL: z.string().min(1).default('gemini-embedding-001'),
  GEMINI_EMBEDDING_DIMENSIONS: z.coerce.number().int().positive().max(3072).default(768),
  GEMINI_EMBEDDING_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(50),
  GEMINI_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),
  SESSION_TOKEN_SECRET: z
    .string()
    .min(32, 'SESSION_TOKEN_SECRET must be configured with at least 32 characters'),
  SESSION_COOKIE_NAME: z.string().min(1).default('docuchat_session'),
  SESSION_TTL_HOURS: z.coerce.number().int().positive().max(720).default(168),
  API_PORT: z.coerce.number().int().positive().default(4000),
  API_BASE_URL: z.string().url().default('http://localhost:4000'),
  WEB_ORIGIN: z.string().url().default('http://localhost:3000'),
  TRUST_PROXY: trustProxySchema,
  STORAGE_ROOT: storageRootSchema,
  MAX_UPLOAD_BYTES: z.coerce.number().int().positive().max(104_857_600).default(26_214_400),
  INGEST_MAX_GLOBAL_QUEUED: z.coerce.number().int().positive().max(500).default(20),
  INGEST_MAX_USER_OUTSTANDING: z.coerce.number().int().positive().max(50).default(3),
  INGEST_MAX_PAGES: z.coerce.number().int().positive().max(2000).default(250),
  INGEST_MAX_CHUNKS: z.coerce.number().int().positive().max(10_000).default(1500),
  INGEST_MAX_EXTRACTED_CHARS: z.coerce.number().int().positive().max(20_000_000).default(2_000_000),
  INGEST_JOB_TIMEOUT_MS: z.coerce.number().int().min(1000).max(600_000).default(120_000),
  INGEST_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(4).default(2),
  INGEST_LEASE_SECONDS: z.coerce.number().int().min(10).max(600).default(60),
  INGEST_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().min(1000).max(120_000).default(15_000),
  INGEST_POLL_INTERVAL_MS: z.coerce.number().int().min(250).max(60_000).default(2_000),
  INGEST_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  RAG_TOP_K: z.coerce.number().int().min(1).max(20).default(6),
  RAG_MIN_SIMILARITY: z.coerce.number().min(0).max(1).default(0.35),
  RAG_MAX_CONTEXT_CHARS: z.coerce.number().int().min(500).max(40_000).default(12_000),
  RAG_MAX_HISTORY_MESSAGES: z.coerce.number().int().min(0).max(20).default(6),
  GEMINI_GENERATION_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),
}).superRefine((data, ctx) => {
  if (data.INGEST_HEARTBEAT_INTERVAL_MS >= data.INGEST_LEASE_SECONDS * 1000) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['INGEST_HEARTBEAT_INTERVAL_MS'],
      message: 'INGEST_HEARTBEAT_INTERVAL_MS must be strictly less than INGEST_LEASE_SECONDS * 1000.',
    });
  }
});

export type AppEnv = z.infer<typeof envSchema>;

export function parseEnv(rawEnv: NodeJS.ProcessEnv = process.env): AppEnv {
  const parsed = envSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  return parsed.data;
}

export const env: AppEnv = parseEnv();
