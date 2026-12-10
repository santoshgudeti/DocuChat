import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import { createPrismaClient } from '../src/db/prisma.js';
import { hashSessionToken } from '../src/services/auth/session.service.js';
import {
  requireOwnedConversation,
  requireOwnedDocument,
} from '../src/services/ownership.service.js';

const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ??
  'postgresql://docuchat:docuchat_dev_only@localhost:5432/docuchat_test?schema=public';

if (!/docuchat_test\b/.test(testDatabaseUrl)) {
  throw new Error(
    `Refusing to run destructive test cleanup against non-test database: ${testDatabaseUrl}`,
  );
}

const testEnv = parseEnv({
  ...process.env,
  NODE_ENV: 'test',
  DATABASE_URL: testDatabaseUrl,
  TEST_DATABASE_URL: testDatabaseUrl,
  SESSION_TOKEN_SECRET: process.env.SESSION_TOKEN_SECRET || randomBytes(32).toString('hex'),
  SESSION_COOKIE_NAME: 'docuchat_session',
  SESSION_TTL_HOURS: '24',
  WEB_ORIGIN: 'http://localhost:3000',
});

const prisma = createPrismaClient(testDatabaseUrl);
const app = createApp({ prisma, env: testEnv, rateLimit: { enabled: false } });

function extractSessionCookie(setCookieHeader: string[] | string | undefined): string {
  const headers = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  const match = headers.find((cookie) => cookie.startsWith(`${testEnv.SESSION_COOKIE_NAME}=`));
  if (!match) {
    throw new Error('Expected session cookie to be set');
  }
  return match.split(';')[0]!;
}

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

describe('Phase 2 Auth, Session Security, and Multi-User Ownership', () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  beforeEach(async () => {
    await resetTestDatabase();
  });

  afterAll(async () => {
    await resetTestDatabase();
    await prisma.$disconnect();
  });

  it('1. registers a user, hashes password with Argon2id, and sets an HttpOnly hashed session cookie', async () => {
    const res = await request(app)
      .post('/auth/register')
      .set('Origin', testEnv.WEB_ORIGIN)
      .send({
        email: '  Alice@Example.com ',
        password: 'StrongPassword123!',
        name: 'Alice',
      });

    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({
      email: 'alice@example.com',
      name: 'Alice',
    });
    expect(res.body.user.passwordHash).toBeUndefined();

    const cookies = res.headers['set-cookie'] as unknown as string[];
    expect(cookies.some((c) => c.includes('HttpOnly') && c.includes('SameSite=Lax'))).toBe(true);

    const rawCookie = extractSessionCookie(cookies);
    const rawToken = rawCookie.split('=')[1]!;

    const dbUser = await prisma.user.findUnique({ where: { email: 'alice@example.com' } });
    expect(dbUser).not.toBeNull();
    expect(dbUser!.passwordHash.startsWith('$argon2id$')).toBe(true);
    expect(dbUser!.passwordHash).not.toContain('StrongPassword123!');

    const dbSession = await prisma.session.findUnique({
      where: { tokenHash: hashSessionToken(rawToken, testEnv.SESSION_TOKEN_SECRET) },
    });
    expect(dbSession).not.toBeNull();
    expect(dbSession!.tokenHash).not.toBe(rawToken);
  });

  it('2. rejects duplicate email registration regardless of casing', async () => {
    await request(app)
      .post('/auth/register')
      .set('Origin', testEnv.WEB_ORIGIN)
      .send({ email: 'alice@example.com', password: 'StrongPassword123!' })
      .expect(201);

    const dup = await request(app)
      .post('/auth/register')
      .set('Origin', testEnv.WEB_ORIGIN)
      .send({ email: 'ALICE@example.com', password: 'AnotherPassword123!' });

    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('EMAIL_ALREADY_EXISTS');
  });

  it('3. rejects invalid registration input with HTTP 400', async () => {
    const badEmail = await request(app)
      .post('/auth/register')
      .set('Origin', testEnv.WEB_ORIGIN)
      .send({ email: 'not-an-email', password: 'StrongPassword123!' });
    expect(badEmail.status).toBe(400);
    expect(badEmail.body.error.code).toBe('VALIDATION_ERROR');

    const shortPassword = await request(app)
      .post('/auth/register')
      .set('Origin', testEnv.WEB_ORIGIN)
      .send({ email: 'bob@example.com', password: 'short' });
    expect(shortPassword.status).toBe(400);
    expect(shortPassword.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('4 & 5. logs in with valid credentials and returns generic 401 on wrong password or unknown email', async () => {
    await request(app)
      .post('/auth/register')
      .set('Origin', testEnv.WEB_ORIGIN)
      .send({ email: 'bob@example.com', password: 'CorrectPassword123!' })
      .expect(201);

    const loginOk = await request(app)
      .post('/auth/login')
      .set('Origin', testEnv.WEB_ORIGIN)
      .send({ email: 'BOB@example.com', password: 'CorrectPassword123!' });
    expect(loginOk.status).toBe(200);
    expect(loginOk.body.user.email).toBe('bob@example.com');
    extractSessionCookie(loginOk.headers['set-cookie']);

    const wrongPass = await request(app)
      .post('/auth/login')
      .set('Origin', testEnv.WEB_ORIGIN)
      .send({ email: 'bob@example.com', password: 'WrongPassword!' });
    expect(wrongPass.status).toBe(401);
    expect(wrongPass.body.error).toEqual({
      code: 'INVALID_CREDENTIALS',
      message: 'Invalid email or password.',
    });

    const unknownEmail = await request(app)
      .post('/auth/login')
      .set('Origin', testEnv.WEB_ORIGIN)
      .send({ email: 'nobody@example.com', password: 'WrongPassword!' });
    expect(unknownEmail.status).toBe(401);
    expect(unknownEmail.body.error).toEqual(wrongPass.body.error);
  });

  it('6 & 7. rejects unauthenticated access and allows authenticated access to /auth/me', async () => {
    await request(app).get('/auth/me').expect(401);
    await request(app).get('/documents').expect(401);

    const registerRes = await request(app)
      .post('/auth/register')
      .set('Origin', testEnv.WEB_ORIGIN)
      .send({ email: 'carol@example.com', password: 'StrongPassword123!', name: 'Carol' })
      .expect(201);

    const cookie = extractSessionCookie(registerRes.headers['set-cookie']);

    const meRes = await request(app).get('/auth/me').set('Cookie', cookie);
    expect(meRes.status).toBe(200);
    expect(meRes.body.user).toMatchObject({
      email: 'carol@example.com',
      name: 'Carol',
    });
  });

  it('8. revokes the session on logout and rejects subsequent requests with that cookie', async () => {
    const registerRes = await request(app)
      .post('/auth/register')
      .set('Origin', testEnv.WEB_ORIGIN)
      .send({ email: 'dave@example.com', password: 'StrongPassword123!' })
      .expect(201);
    const cookie = extractSessionCookie(registerRes.headers['set-cookie']);

    // Enforce CSRF defense on cookie-authenticated mutations
    await request(app).post('/auth/logout').set('Cookie', cookie).expect(403);
    await request(app)
      .post('/auth/logout')
      .set('Cookie', cookie)
      .set('Origin', 'https://evil.example')
      .expect(403);

    const logoutRes = await request(app)
      .post('/auth/logout')
      .set('Cookie', cookie)
      .set('Origin', testEnv.WEB_ORIGIN)
      .set('X-CSRF-Protection', '1');
    expect(logoutRes.status).toBe(200);

    await request(app).get('/auth/me').set('Cookie', cookie).expect(401);
  });

  it('9. rejects invalid or expired session cookies', async () => {
    await request(app)
      .get('/auth/me')
      .set('Cookie', `${testEnv.SESSION_COOKIE_NAME}=invalid-token-value`)
      .expect(401);

    const user = await prisma.user.create({
      data: {
        email: 'expired@example.com',
        passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$aaaaaaaaaaaaaaaaaaaaaa$bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      },
    });

    const rawExpiredToken = 'expired_raw_token_example_123456';
    const tokenHash = hashSessionToken(rawExpiredToken, testEnv.SESSION_TOKEN_SECRET);
    await prisma.session.create({
      data: {
        userId: user.id,
        tokenHash,
        expiresAt: new Date(Date.now() - 60_000),
      },
    });

    await request(app)
      .get('/auth/me')
      .set('Cookie', `${testEnv.SESSION_COOKIE_NAME}=${rawExpiredToken}`)
      .expect(401);

    const cleanedSession = await prisma.session.findUnique({ where: { tokenHash } });
    expect(cleanedSession).toBeNull();
  });

  it('10. enforces multi-user isolation so User A cannot read User B documents or conversations', async () => {
    const regA = await request(app)
      .post('/auth/register')
      .set('Origin', testEnv.WEB_ORIGIN)
      .send({ email: 'usera@example.com', password: 'StrongPassword123!' })
      .expect(201);
    const cookieA = extractSessionCookie(regA.headers['set-cookie']);

    const regB = await request(app)
      .post('/auth/register')
      .set('Origin', testEnv.WEB_ORIGIN)
      .send({ email: 'userb@example.com', password: 'StrongPassword123!' })
      .expect(201);
    const cookieB = extractSessionCookie(regB.headers['set-cookie']);
    const userBId = regB.body.user.id as string;
    const userAId = regA.body.user.id as string;

    const docB = await prisma.document.create({
      data: {
        userId: userBId,
        title: 'Secret Contract',
        originalFilename: 'secret-contract.pdf',
        mimeType: 'application/pdf',
        fileSize: 2048,
      },
    });

    const convB = await prisma.conversation.create({
      data: {
        userId: userBId,
        title: 'Private Questions',
      },
    });

    const listA = await request(app).get('/documents').set('Cookie', cookieA);
    expect(listA.status).toBe(200);
    expect(listA.body.documents).toEqual([]);

    const getBAsA = await request(app).get(`/documents/${docB.id}`).set('Cookie', cookieA);
    expect(getBAsA.status).toBe(404);

    const listB = await request(app).get('/documents').set('Cookie', cookieB);
    expect(listB.status).toBe(200);
    expect(listB.body.documents).toHaveLength(1);
    expect(listB.body.documents[0].id).toBe(docB.id);

    const getBAsB = await request(app).get(`/documents/${docB.id}`).set('Cookie', cookieB);
    expect(getBAsB.status).toBe(200);
    expect(getBAsB.body.document.title).toBe('Secret Contract');

    await expect(requireOwnedDocument(prisma, docB.id, userAId)).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(requireOwnedConversation(prisma, convB.id, userAId)).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(requireOwnedConversation(prisma, convB.id, userBId)).resolves.toMatchObject({
      id: convB.id,
    });
  });
});
