import './load-env.js';
import { isIP } from 'node:net';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const NAMED_TRUST_PROXIES = new Set(['loopback', 'linklocal', 'uniquelocal']);
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

export type TrustProxySetting = boolean | number | string;

export const DEFAULT_API_HOST = '0.0.0.0';

const portSchema = z.coerce.number().int().min(1).max(65535);
const optionalPortSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  portSchema.optional(),
);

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

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const HEX_64_REGEX = /^[0-9a-f]{64}$/i;
// Rejects predictable repeated hex placeholders without claiming format validation proves randomness.
// Operators must generate secrets with a CSPRNG, e.g.:
//   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
const REPEATED_HEX_PLACEHOLDER_REGEX = /^([0-9a-f]{1,8})\1+$/i;

const databaseUrlSchema = z
  .string()
  .trim()
  .min(1, 'DATABASE_URL is required')
  .refine(
    (val) => {
      try {
        const parsed = new URL(val);
        return parsed.protocol === 'postgresql:' || parsed.protocol === 'postgres:';
      } catch {
        return false;
      }
    },
    { message: 'DATABASE_URL must be a valid postgres:// or postgresql:// connection URI.' },
  );

const sessionSecretSchema = z
  .string()
  .trim()
  .min(32, 'SESSION_TOKEN_SECRET must be configured with at least 32 characters');

function parseBareHttpOrigin(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }

  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    (parsed.pathname !== '/' && parsed.pathname !== '') ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    return null;
  }

  return parsed.origin;
}

const optionalTrimmedStringSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).optional(),
);

const supabaseUrlSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z
    .string()
    .trim()
    .transform((raw, ctx) => {
      const origin = parseBareHttpOrigin(raw);
      if (!origin) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'SUPABASE_URL must be a bare http/https origin without path, query, or hash.',
        });
        return z.NEVER;
      }
      return origin;
    })
    .optional(),
);

const supabaseBucketSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z
    .string()
    .trim()
    .regex(
      /^[a-z0-9][a-z0-9._-]{0,62}$/,
      'SUPABASE_STORAGE_BUCKET must be 1-63 lowercase alphanumeric, dot, underscore, or hyphen characters.',
    )
    .optional(),
);

const webOriginSchema = z
  .string()
  .trim()
  .default('http://localhost:3000')
  .transform((raw, ctx) => {
    const origin = parseBareHttpOrigin(raw);
    if (!origin) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'WEB_ORIGIN must be a bare http/https origin without path, query, or hash.',
      });
      return z.NEVER;
    }

    return origin;
  });

const storageRootSchema = z
  .string()
  .trim()
  .min(1)
  .default('./storage')
  .transform((raw) => (isAbsolute(raw) ? resolve(raw) : resolve(projectRoot, raw)));

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: databaseUrlSchema,
  TEST_DATABASE_URL: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_GENERATION_MODEL: z.string().min(1).default('gemini-3.5-flash-lite'),
  GEMINI_EMBEDDING_MODEL: z.string().min(1).default('gemini-embedding-001'),
  GEMINI_EMBEDDING_DIMENSIONS: z.coerce.number().int().positive().max(3072).default(768),
  GEMINI_EMBEDDING_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(50),
  GEMINI_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),
  SESSION_TOKEN_SECRET: sessionSecretSchema,
  SESSION_COOKIE_NAME: z.string().min(1).default('docuchat_session'),
  SESSION_TTL_HOURS: z.coerce.number().int().positive().max(720).default(168),
  PORT: optionalPortSchema,
  API_PORT: portSchema.default(4000),
  API_BASE_URL: z.string().url().default('http://localhost:4000'),
  WEB_ORIGIN: webOriginSchema,
  TRUST_PROXY: trustProxySchema,
  STORAGE_ROOT: storageRootSchema,
  SUPABASE_URL: supabaseUrlSchema,
  SUPABASE_SERVICE_ROLE_KEY: optionalTrimmedStringSchema,
  SUPABASE_STORAGE_BUCKET: supabaseBucketSchema,
  SUPABASE_STORAGE_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),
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

  const hasAnySupabaseSetting =
    data.SUPABASE_URL !== undefined ||
    data.SUPABASE_SERVICE_ROLE_KEY !== undefined ||
    data.SUPABASE_STORAGE_BUCKET !== undefined;
  if (hasAnySupabaseSetting) {
    if (!data.SUPABASE_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SUPABASE_URL'],
        message: 'SUPABASE_URL is required when Supabase Storage is configured.',
      });
    }
    if (!data.SUPABASE_SERVICE_ROLE_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SUPABASE_SERVICE_ROLE_KEY'],
        message: 'SUPABASE_SERVICE_ROLE_KEY is required when Supabase Storage is configured.',
      });
    }
  }
});

export type AppEnv = z.infer<typeof envSchema>;

export interface SupabaseStorageEnvConfig {
  url: string;
  serviceRoleKey: string;
  bucket: string;
  timeoutMs: number;
}

export function resolveSupabaseStorageConfig(
  appEnv: Pick<
    AppEnv,
    'SUPABASE_URL' | 'SUPABASE_SERVICE_ROLE_KEY' | 'SUPABASE_STORAGE_BUCKET' | 'SUPABASE_STORAGE_TIMEOUT_MS'
  >,
): SupabaseStorageEnvConfig | null {
  if (!appEnv.SUPABASE_URL || !appEnv.SUPABASE_SERVICE_ROLE_KEY) {
    return null;
  }
  return {
    url: appEnv.SUPABASE_URL,
    serviceRoleKey: appEnv.SUPABASE_SERVICE_ROLE_KEY,
    bucket: appEnv.SUPABASE_STORAGE_BUCKET ?? 'docuchat-pdfs',
    timeoutMs: appEnv.SUPABASE_STORAGE_TIMEOUT_MS,
  };
}

export function resolveApiListenPort(appEnv: Pick<AppEnv, 'PORT' | 'API_PORT'>): number {
  return appEnv.PORT ?? appEnv.API_PORT;
}

export function parseEnv(rawEnv: NodeJS.ProcessEnv = process.env): AppEnv {
  const parsed = envSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${issues}`);
  }

  const data = parsed.data;
  if (data.NODE_ENV === 'production') {
    const prodIssues: string[] = [];

    if (!HEX_64_REGEX.test(data.SESSION_TOKEN_SECRET)) {
      prodIssues.push(
        'SESSION_TOKEN_SECRET: SESSION_TOKEN_SECRET must be exactly 64 hexadecimal characters in production; generate it with a CSPRNG (e.g., node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))").',
      );
    } else if (REPEATED_HEX_PLACEHOLDER_REGEX.test(data.SESSION_TOKEN_SECRET)) {
      prodIssues.push(
        'SESSION_TOKEN_SECRET: SESSION_TOKEN_SECRET must not be a repeated hexadecimal placeholder; generate it using a CSPRNG.',
      );
    }
    if (!data.GEMINI_API_KEY || data.GEMINI_API_KEY.trim().length === 0) {
      prodIssues.push('GEMINI_API_KEY: GEMINI_API_KEY is required in production.');
    }
    if (!rawEnv.WEB_ORIGIN || rawEnv.WEB_ORIGIN.trim().length === 0) {
      prodIssues.push('WEB_ORIGIN: WEB_ORIGIN must be explicitly set in production.');
    } else {
      const originUrl = new URL(data.WEB_ORIGIN);
      if (originUrl.protocol !== 'https:' && !LOOPBACK_HOSTS.has(originUrl.hostname)) {
        prodIssues.push('WEB_ORIGIN: Non-loopback WEB_ORIGIN must use https:// in production.');
      }
    }
    if (!rawEnv.STORAGE_ROOT || rawEnv.STORAGE_ROOT.trim().length === 0) {
      prodIssues.push('STORAGE_ROOT: STORAGE_ROOT must be explicitly configured in production.');
    }
    if (data.SUPABASE_URL) {
      const supabaseParsed = new URL(data.SUPABASE_URL);
      if (supabaseParsed.protocol !== 'https:' && !LOOPBACK_HOSTS.has(supabaseParsed.hostname)) {
        prodIssues.push('SUPABASE_URL: Non-loopback SUPABASE_URL must use https:// in production.');
      }
    }
    if (!rawEnv.TRUST_PROXY || rawEnv.TRUST_PROXY.trim().length === 0) {
      prodIssues.push('TRUST_PROXY: TRUST_PROXY must be explicitly configured in production.');
    }

    if (prodIssues.length > 0) {
      throw new Error(`Invalid environment configuration: ${prodIssues.join('; ')}`);
    }
  }

  return data;
}

export const env: AppEnv = parseEnv();
