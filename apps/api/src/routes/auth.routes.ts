import { Router, type RequestHandler } from 'express';
import type { PrismaClient } from '@prisma/client';
import type { AuthResponse } from '@docuchat/shared';
import { z } from 'zod';
import {
  hashPassword,
  verifyPassword,
} from '../services/auth/password.service.js';
import {
  createSession,
  getClearSessionCookieOptions,
  getSessionCookieOptions,
  revokeSessionByToken,
} from '../services/auth/session.service.js';
import { conflict, unauthorized } from '../utils/errors.js';

// Precomputed Argon2id hash used when an account does not exist so login timing
// stays comparable to a failed password verification.
const DUMMY_ARGON2_HASH =
  '$argon2id$v=19$m=65536,t=3,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

const registerSchema = z.object({
  email: z.string().trim().email('Please enter a valid email address.').max(255),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters.')
    .max(128, 'Password must not exceed 128 characters.'),
  name: z.string().trim().min(1, 'Name cannot be empty.').max(100).optional(),
});

const loginSchema = z.object({
  email: z.string().trim().email('Please enter a valid email address.').max(255),
  password: z.string().min(1, 'Password is required.').max(128),
});

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export interface AuthRouterDeps {
  prisma: PrismaClient;
  requireAuth: RequestHandler;
  registerRateLimiter: RequestHandler;
  loginRateLimiter: RequestHandler;
  cookieName: string;
  sessionSecret: string;
  sessionTtlHours: number;
  nodeEnv: 'development' | 'test' | 'production';
}

export function createAuthRouter(deps: AuthRouterDeps): Router {
  const router = Router();

  router.post('/register', deps.registerRateLimiter, async (req, res) => {
    const input = registerSchema.parse(req.body);
    const email = normalizeEmail(input.email);

    const existing = await deps.prisma.user.findUnique({
      where: { email },
      select: { id: true },
    });

    if (existing) {
      throw conflict('An account with this email already exists.', 'EMAIL_ALREADY_EXISTS');
    }

    const passwordHash = await hashPassword(input.password);
    const user = await deps.prisma.user.create({
      data: {
        email,
        passwordHash,
        name: input.name ?? null,
      },
      select: {
        id: true,
        email: true,
        name: true,
        createdAt: true,
      },
    });

    const { rawToken } = await createSession(
      deps.prisma,
      user.id,
      deps.sessionSecret,
      deps.sessionTtlHours,
    );

    res.cookie(
      deps.cookieName,
      rawToken,
      getSessionCookieOptions(deps.nodeEnv, deps.sessionTtlHours),
    );

    const payload: AuthResponse = {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        createdAt: user.createdAt.toISOString(),
      },
    };
    res.status(201).json(payload);
  });

  router.post('/login', deps.loginRateLimiter, async (req, res) => {
    const input = loginSchema.parse(req.body);
    const email = normalizeEmail(input.email);

    const user = await deps.prisma.user.findUnique({
      where: { email },
      select: {
        id: true,
        email: true,
        name: true,
        passwordHash: true,
        createdAt: true,
      },
    });

    if (!user) {
      await verifyPassword(DUMMY_ARGON2_HASH, input.password);
      throw unauthorized('Invalid email or password.', 'INVALID_CREDENTIALS');
    }

    const passwordMatches = await verifyPassword(user.passwordHash, input.password);
    if (!passwordMatches) {
      throw unauthorized('Invalid email or password.', 'INVALID_CREDENTIALS');
    }

    const { rawToken } = await createSession(
      deps.prisma,
      user.id,
      deps.sessionSecret,
      deps.sessionTtlHours,
    );

    res.cookie(
      deps.cookieName,
      rawToken,
      getSessionCookieOptions(deps.nodeEnv, deps.sessionTtlHours),
    );

    const payload: AuthResponse = {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        createdAt: user.createdAt.toISOString(),
      },
    };
    res.status(200).json(payload);
  });

  router.post('/logout', async (req, res) => {
    const rawToken = req.cookies?.[deps.cookieName];
    if (typeof rawToken === 'string' && rawToken.length > 0) {
      await revokeSessionByToken(deps.prisma, rawToken, deps.sessionSecret);
    }

    res.clearCookie(deps.cookieName, getClearSessionCookieOptions(deps.nodeEnv));
    res.status(200).json({ ok: true });
  });

  router.get('/me', deps.requireAuth, (req, res) => {
    const payload: AuthResponse = {
      user: req.auth!.user,
    };
    res.status(200).json(payload);
  });

  return router;
}
