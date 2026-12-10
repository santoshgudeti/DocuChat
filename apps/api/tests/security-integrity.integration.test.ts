import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import { createPrismaClient } from '../src/db/prisma.js';
import { findValidSession, hashSessionToken } from '../src/services/auth/session.service.js';

const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ??
  'postgresql://docuchat:docuchat_dev_only@localhost:5432/docuchat_test?schema=public';

if (!/docuchat_test\b/.test(testDatabaseUrl)) {
  throw new Error(
    `Refusing to run destructive test cleanup against non-test database: ${testDatabaseUrl}`,
  );
}

function makeTestEnv(overrides: Record<string, string> = {}) {
  return parseEnv({
    ...process.env,
    NODE_ENV: 'test',
    DATABASE_URL: testDatabaseUrl,
    TEST_DATABASE_URL: testDatabaseUrl,
    SESSION_TOKEN_SECRET: process.env.SESSION_TOKEN_SECRET || randomBytes(32).toString('hex'),
    SESSION_COOKIE_NAME: 'docuchat_session',
    SESSION_TTL_HOURS: '24',
    WEB_ORIGIN: 'http://localhost:3000',
    TRUST_PROXY: 'false',
    ...overrides,
  });
}

const prisma = createPrismaClient(testDatabaseUrl);

async function resetTestDatabase() {
  await prisma.storageDeletionTask.deleteMany();
  await prisma.messageSource.deleteMany();
  await prisma.message.deleteMany();
  await prisma.conversation.deleteMany();
  await prisma.documentChunk.deleteMany();
  await prisma.documentVersion.deleteMany();
  await prisma.document.deleteMany();
  await prisma.session.deleteMany();
  await prisma.user.deleteMany();
}

describe('Phase 2.1 Security & Database Integrity Fixes', () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await resetTestDatabase();
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await resetTestDatabase();
    await prisma.$disconnect();
  });

  describe('FIX 1: TRUST_PROXY validation & X-Forwarded-For spoofing defense', () => {
    it('defaults TRUST_PROXY to false, rejects unsafe true, and accepts strict proxy settings', () => {
      expect(makeTestEnv().TRUST_PROXY).toBe(false);
      expect(() => makeTestEnv({ TRUST_PROXY: 'true' })).toThrow(/TRUST_PROXY/);
      expect(() => makeTestEnv({ TRUST_PROXY: 'invalid-proxy' })).toThrow(/TRUST_PROXY/);
      expect(makeTestEnv({ TRUST_PROXY: '1' }).TRUST_PROXY).toBe(1);
      expect(makeTestEnv({ TRUST_PROXY: 'loopback' }).TRUST_PROXY).toBe('loopback');
      expect(makeTestEnv({ TRUST_PROXY: '10.0.0.0/8' }).TRUST_PROXY).toBe('10.0.0.0/8');
    });

    it('blocks forged X-Forwarded-For rotation when TRUST_PROXY=false', async () => {
      const app = createApp({
        prisma,
        env: makeTestEnv({ TRUST_PROXY: 'false' }),
        rateLimit: { enabled: true, windowMs: 60_000, loginMax: 2, registerMax: 2 },
      });

      await request(app)
        .post('/auth/login')
        .set('Origin', 'http://localhost:3000')
        .set('X-Forwarded-For', '198.51.100.1')
        .send({})
        .expect(400);

      await request(app)
        .post('/auth/login')
        .set('Origin', 'http://localhost:3000')
        .set('X-Forwarded-For', '198.51.100.2')
        .send({})
        .expect(400);

      const third = await request(app)
        .post('/auth/login')
        .set('Origin', 'http://localhost:3000')
        .set('X-Forwarded-For', '198.51.100.3')
        .send({});
      expect(third.status).toBe(429);
    });

    it('honors forwarded client IP when TRUST_PROXY is explicitly configured', async () => {
      const app = createApp({
        prisma,
        env: makeTestEnv({ TRUST_PROXY: 'loopback' }),
        rateLimit: { enabled: true, windowMs: 60_000, loginMax: 2, registerMax: 2 },
      });

      await request(app)
        .post('/auth/login')
        .set('Origin', 'http://localhost:3000')
        .set('X-Forwarded-For', '203.0.113.10')
        .send({})
        .expect(400);
      await request(app)
        .post('/auth/login')
        .set('Origin', 'http://localhost:3000')
        .set('X-Forwarded-For', '203.0.113.10')
        .send({})
        .expect(400);
      await request(app)
        .post('/auth/login')
        .set('Origin', 'http://localhost:3000')
        .set('X-Forwarded-For', '203.0.113.10')
        .send({})
        .expect(429);

      // Different client behind the trusted loopback proxy gets its own bucket
      await request(app)
        .post('/auth/login')
        .set('Origin', 'http://localhost:3000')
        .set('X-Forwarded-For', '203.0.113.11')
        .send({})
        .expect(400);
    });
  });

  describe('FIX 2: Independent registration and login rate limiters', () => {
    it('exhausting login limiter does not block registration, and both enforce 429', async () => {
      const app = createApp({
        prisma,
        env: makeTestEnv(),
        rateLimit: { enabled: true, windowMs: 60_000, loginMax: 3, registerMax: 2 },
      });

      for (let i = 0; i < 3; i++) {
        await request(app)
          .post('/auth/login')
          .set('Origin', 'http://localhost:3000')
          .send({})
          .expect(400);
      }

      const loginBlocked = await request(app)
        .post('/auth/login')
        .set('Origin', 'http://localhost:3000')
        .send({});
      expect(loginBlocked.status).toBe(429);
      expect(loginBlocked.body.error.code).toBe('RATE_LIMITED');

      // Registration remains independently available within its own limit
      await request(app)
        .post('/auth/register')
        .set('Origin', 'http://localhost:3000')
        .send({})
        .expect(400);
    });

    it('exhausting registration limiter does not block login, and enforces 429', async () => {
      const app = createApp({
        prisma,
        env: makeTestEnv(),
        rateLimit: { enabled: true, windowMs: 60_000, loginMax: 3, registerMax: 2 },
      });

      for (let i = 0; i < 2; i++) {
        await request(app)
          .post('/auth/register')
          .set('Origin', 'http://localhost:3000')
          .send({})
          .expect(400);
      }

      const regBlocked = await request(app)
        .post('/auth/register')
        .set('Origin', 'http://localhost:3000')
        .send({});
      expect(regBlocked.status).toBe(429);
      expect(regBlocked.body.error.code).toBe('RATE_LIMITED');

      // Login remains independently available within its own limit
      await request(app)
        .post('/auth/login')
        .set('Origin', 'http://localhost:3000')
        .send({})
        .expect(400);
    });
  });

  describe('FIX 3: CSRF enforcement across all mutating endpoints', () => {
    it('enforces Origin and custom CSRF header on login, register, logout, and safe methods', async () => {
      const env = makeTestEnv();
      const app = createApp({
        prisma,
        env,
        rateLimit: { enabled: false },
      });

      // Safe methods are not blocked
      await request(app).get('/health').expect(200);
      await request(app).get('/auth/me').expect(401);
      await request(app).options('/auth/login').set('Origin', env.WEB_ORIGIN).expect(204);

      // Login & register without Origin and without X-CSRF-Protection are rejected
      await request(app)
        .post('/auth/login')
        .send({ email: 'a@example.com', password: 'StrongPassword123!' })
        .expect(403);
      await request(app)
        .post('/auth/register')
        .send({ email: 'a@example.com', password: 'StrongPassword123!' })
        .expect(403);

      // Wrong Origin & Origin: null are rejected (even if X-CSRF-Protection is set)
      await request(app)
        .post('/auth/login')
        .set('Origin', 'https://evil.example')
        .set('X-CSRF-Protection', '1')
        .send({ email: 'a@example.com', password: 'StrongPassword123!' })
        .expect(403);
      await request(app)
        .post('/auth/register')
        .set('Origin', 'null')
        .send({ email: 'a@example.com', password: 'StrongPassword123!' })
        .expect(403);

      // Accepted custom header without Origin succeeds for registration
      const regWithHeader = await request(app)
        .post('/auth/register')
        .set('X-CSRF-Protection', '1')
        .send({ email: 'csrf@example.com', password: 'StrongPassword123!' });
      expect(regWithHeader.status).toBe(201);

      const cookie = (regWithHeader.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

      // Correct Origin succeeds for login
      await request(app)
        .post('/auth/login')
        .set('Origin', env.WEB_ORIGIN)
        .send({ email: 'csrf@example.com', password: 'StrongPassword123!' })
        .expect(200);

      // Authenticated mutation without Origin or X-CSRF-Protection or with bad Origin is rejected
      await request(app).post('/auth/logout').set('Cookie', cookie).expect(403);
      await request(app)
        .post('/auth/logout')
        .set('Cookie', cookie)
        .set('Origin', 'null')
        .expect(403);

      // Authenticated mutation with matching Origin succeeds
      await request(app)
        .post('/auth/logout')
        .set('Cookie', cookie)
        .set('Origin', env.WEB_ORIGIN)
        .expect(200);
    });
  });

  describe('FIX 4: Session lastUsedAt concurrent revocation race handling', () => {
    it('treats concurrent session deletion during lastUsedAt refresh as invalid (null / 401)', async () => {
      const env = makeTestEnv();
      const app = createApp({ prisma, env, rateLimit: { enabled: false } });

      const user = await prisma.user.create({
        data: {
          email: 'race@example.com',
          passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$aaaaaaaaaaaaaaaaaaaaaa$bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        },
      });

      const rawToken = 'race_condition_token_example_123456';
      const tokenHash = hashSessionToken(rawToken, env.SESSION_TOKEN_SECRET);
      await prisma.session.create({
        data: {
          userId: user.id,
          tokenHash,
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
          lastUsedAt: new Date(Date.now() - 10 * 60 * 1000), // older than 5-min refresh threshold
        },
      });

      vi.spyOn(prisma.session, 'updateMany').mockResolvedValueOnce({ count: 0 });
      const result = await findValidSession(prisma, rawToken, env.SESSION_TOKEN_SECRET);
      expect(result).toBeNull();

      vi.spyOn(prisma.session, 'updateMany').mockResolvedValueOnce({ count: 0 });
      await request(app)
        .get('/auth/me')
        .set('Cookie', `${env.SESSION_COOKIE_NAME}=${rawToken}`)
        .expect(401);
    });

    it('propagates genuine database errors rather than treating them as valid sessions', async () => {
      const env = makeTestEnv();
      const user = await prisma.user.create({
        data: {
          email: 'dberr@example.com',
          passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$aaaaaaaaaaaaaaaaaaaaaa$bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        },
      });

      const rawToken = 'db_error_token_example_123456';
      const tokenHash = hashSessionToken(rawToken, env.SESSION_TOKEN_SECRET);
      await prisma.session.create({
        data: {
          userId: user.id,
          tokenHash,
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
          lastUsedAt: new Date(Date.now() - 10 * 60 * 1000),
        },
      });

      vi.spyOn(prisma.session, 'updateMany').mockRejectedValueOnce(new Error('DB connection lost'));
      await expect(findValidSession(prisma, rawToken, env.SESSION_TOKEN_SECRET)).rejects.toThrow(
        'DB connection lost',
      );
    });
  });

  describe('FIX 5: Active-version parent-document composite FK integrity', () => {
    it('allows own version or null, rejects another document version, and clears on version delete', async () => {
      const user = await prisma.user.create({
        data: {
          email: 'versions@example.com',
          passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$aaaaaaaaaaaaaaaaaaaaaa$bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        },
      });

      // 2. Document can start with null activeVersionId
      const docA = await prisma.document.create({
        data: {
          userId: user.id,
          title: 'Doc A',
          originalFilename: 'a.pdf',
          mimeType: 'application/pdf',
          fileSize: 100,
          activeVersionId: null,
        },
      });
      expect(docA.activeVersionId).toBeNull();

      const docB = await prisma.document.create({
        data: {
          userId: user.id,
          title: 'Doc B',
          originalFilename: 'b.pdf',
          mimeType: 'application/pdf',
          fileSize: 200,
          activeVersionId: null,
        },
      });

      const verA1 = await prisma.documentVersion.create({
        data: {
          documentId: docA.id,
          versionNumber: 1,
          originalFilename: 'a.pdf',
          mimeType: 'application/pdf',
          fileSize: 100,
          storageKey: `key-${docA.id}-v1`,
          contentHash: 'hash-a1',
        },
      });

      const verB1 = await prisma.documentVersion.create({
        data: {
          documentId: docB.id,
          versionNumber: 1,
          originalFilename: 'b.pdf',
          mimeType: 'application/pdf',
          fileSize: 200,
          storageKey: `key-${docB.id}-v1`,
          contentHash: 'hash-b1',
        },
      });

      // 1. Document can reference its own version
      const updatedDocA = await prisma.document.update({
        where: { id: docA.id },
        data: { activeVersionId: verA1.id },
      });
      expect(updatedDocA.activeVersionId).toBe(verA1.id);

      // 3. Document cannot reference another document's version (composite FK rejects)
      await expect(
        prisma.document.update({
          where: { id: docA.id },
          data: { activeVersionId: verB1.id },
        }),
      ).rejects.toThrow(/documents_id_active_version_id_fkey/);

      // 4. Deleting an active version safely nulls active_version_id without deleting the Document
      await prisma.documentVersion.delete({
        where: { id: verA1.id },
      });

      const reloadedDocA = await prisma.document.findUnique({ where: { id: docA.id } });
      expect(reloadedDocA).not.toBeNull();
      expect(reloadedDocA!.activeVersionId).toBeNull();
    });
  });
});
