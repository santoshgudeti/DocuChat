import { randomBytes } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import { sanitizeErrorForLog } from '../src/utils/errors.js';

function makeValidProdEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://prod_user:strong_db_pass@db.internal:5432/docuchat?sslmode=require',
    GEMINI_API_KEY: 'test-nonempty-server-key-for-env-validation',
    SESSION_TOKEN_SECRET: randomBytes(32).toString('hex'),
    WEB_ORIGIN: 'https://docuchat.example.com',
    STORAGE_ROOT: '/var/data/docuchat-storage',
    TRUST_PROXY: '1',
  };

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

describe('Phase 6.4: Production security hardening', () => {
  it('enforces explicit non-default production env configuration and validates origins/secrets/DB URIs', () => {
    const valid = parseEnv(makeValidProdEnv({ WEB_ORIGIN: 'https://docuchat.example.com/' }));
    expect(valid.NODE_ENV).toBe('production');
    expect(valid.WEB_ORIGIN).toBe('https://docuchat.example.com');
    expect(valid.TRUST_PROXY).toBe(1);

    // Silent dev fallback omissions must fail fast in production
    expect(() => parseEnv(makeValidProdEnv({ GEMINI_API_KEY: undefined }))).toThrow(/GEMINI_API_KEY/);
    expect(() => parseEnv(makeValidProdEnv({ GEMINI_API_KEY: '   ' }))).toThrow(/GEMINI_API_KEY/);
    expect(() => parseEnv(makeValidProdEnv({ WEB_ORIGIN: undefined }))).toThrow(/WEB_ORIGIN/);
    expect(() => parseEnv(makeValidProdEnv({ STORAGE_ROOT: undefined }))).toThrow(/STORAGE_ROOT/);
    expect(() => parseEnv(makeValidProdEnv({ TRUST_PROXY: undefined }))).toThrow(/TRUST_PROXY/);

    // Invalid production origins, weak secrets, and invalid DB URLs must reject
    expect(() =>
      parseEnv(makeValidProdEnv({ WEB_ORIGIN: 'http://docuchat.example.com' })),
    ).toThrow(/https:\/\//);
    expect(() =>
      parseEnv(makeValidProdEnv({ WEB_ORIGIN: 'https://docuchat.example.com/app' })),
    ).toThrow(/bare http\/https origin/);
    expect(() => parseEnv(makeValidProdEnv({ DATABASE_URL: 'not-a-db-uri' }))).toThrow(
      /DATABASE_URL/,
    );
  });

  it('requires SESSION_TOKEN_SECRET in production to be 64 non-placeholder hex chars while preserving dev/test behavior', () => {
    const validHex = randomBytes(32).toString('hex');
    const validUpperHex = validHex.toUpperCase();
    expect(parseEnv(makeValidProdEnv({ SESSION_TOKEN_SECRET: validHex })).SESSION_TOKEN_SECRET).toBe(
      validHex,
    );
    expect(
      parseEnv(makeValidProdEnv({ SESSION_TOKEN_SECRET: validUpperHex })).SESSION_TOKEN_SECRET,
    ).toBe(validUpperHex);

    // Too short (even if >= 32 hex chars)
    expect(() => parseEnv(makeValidProdEnv({ SESSION_TOKEN_SECRET: 'a1b2c3d4'.repeat(4) }))).toThrow(
      /64 hexadecimal characters/,
    );
    // Too long
    expect(() =>
      parseEnv(makeValidProdEnv({ SESSION_TOKEN_SECRET: `${validHex}ab` })),
    ).toThrow(/64 hexadecimal characters/);
    // Non-hexadecimal characters (64 chars with 'g'/'z')
    expect(() =>
      parseEnv(makeValidProdEnv({ SESSION_TOKEN_SECRET: 'z'.repeat(64) })),
    ).toThrow(/64 hexadecimal characters/);
    // Predictable repeated hexadecimal placeholders
    expect(() => parseEnv(makeValidProdEnv({ SESSION_TOKEN_SECRET: '0'.repeat(64) }))).toThrow(
      /repeated hexadecimal placeholder/,
    );
    expect(() =>
      parseEnv(makeValidProdEnv({ SESSION_TOKEN_SECRET: 'deadbeef'.repeat(8) })),
    ).toThrow(/repeated hexadecimal placeholder/);

    // Development and test still preserve the 32-char minimum without requiring 64-hex
    const devNonHex = 'dev-secret-non-hex-value-32-chars!!';
    expect(
      parseEnv({
        NODE_ENV: 'development',
        DATABASE_URL: 'postgresql://docuchat:pass@localhost:5432/docuchat',
        SESSION_TOKEN_SECRET: devNonHex,
      }).SESSION_TOKEN_SECRET,
    ).toBe(devNonHex);
    expect(
      parseEnv({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://docuchat:pass@localhost:5432/docuchat_test',
        SESSION_TOKEN_SECRET: 'a'.repeat(32),
      }).SESSION_TOKEN_SECRET,
    ).toBe('a'.repeat(32));
  });

  it('redacts filesystem paths, database URL credentials, query secrets, and API keys in logs', () => {
    const leaky = new Error(
      'Failed connecting postgresql://admin:SuperSecretPass@db.internal:5432/docuchat while calling https://api.example.com/v1?key=secret-token-123 with AIzaSyDummyKeyValue1234567890 for /var/data/docuchat-storage/file.pdf and C:\\private\\doc.pdf',
    );
    const sanitized = sanitizeErrorForLog(leaky);

    expect(sanitized).not.toContain('SuperSecretPass');
    expect(sanitized).not.toContain('secret-token-123');
    expect(sanitized).not.toContain('AIzaSyDummyKeyValue1234567890');
    expect(sanitized).not.toContain('/var/data/docuchat-storage');
    expect(sanitized).not.toContain('C:\\private');
    expect(sanitized).toContain('<redacted>');
    expect(sanitized).toContain('<redacted-key>');
    expect(sanitized).toContain('<path>');
  });

  it('sets no-store cache headers on private API routes, strips X-Powered-By, and prevents spoofed leftmost X-Forwarded-For bypass', async () => {
    const prodEnv = makeValidProdEnv({ TRUST_PROXY: '1' });
    const mockPrisma = {
      $queryRaw: async () => [{ '?column?': 1 }],
    } as unknown as PrismaClient;

    const app = createApp({
      prisma: mockPrisma,
      env: parseEnv(prodEnv),
      rateLimit: { enabled: true, windowMs: 60_000, loginMax: 2 },
    });

    // Private /auth, /documents, /conversations routes must emit Cache-Control: no-store and no X-Powered-By
    const meRes = await request(app).get('/auth/me');
    expect(meRes.status).toBe(401);
    expect(meRes.headers['cache-control']).toBe('no-store');
    expect(meRes.headers['x-powered-by']).toBeUndefined();
    expect(meRes.headers['x-content-type-options']).toBe('nosniff');

    const docsRes = await request(app).get('/documents');
    expect(docsRes.status).toBe(401);
    expect(docsRes.headers['cache-control']).toBe('no-store');

    const convRes = await request(app).get('/conversations');
    expect(convRes.status).toBe(401);
    expect(convRes.headers['cache-control']).toBe('no-store');

    // Spoofing leftmost X-Forwarded-For values while the proxy hop (rightmost) stays 198.51.100.42
    // must still count against the single rate-limit bucket (limit=2 -> 3rd returns 429).
    for (const spoofedLeftIp of ['203.0.113.1', '203.0.113.2']) {
      const res = await request(app)
        .post('/auth/login')
        .set('Origin', 'https://docuchat.example.com')
        .set('X-CSRF-Protection', '1')
        .set('X-Forwarded-For', `${spoofedLeftIp}, 198.51.100.42`)
        .send({}); // invalid Zod body -> 400 after limiter
      expect(res.status).toBe(400);
    }

    const rateLimited = await request(app)
      .post('/auth/login')
      .set('Origin', 'https://docuchat.example.com')
      .set('X-CSRF-Protection', '1')
      .set('X-Forwarded-For', '203.0.113.99, 198.51.100.42')
      .send({});
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.body.error.code).toBe('RATE_LIMITED');
  });
});
