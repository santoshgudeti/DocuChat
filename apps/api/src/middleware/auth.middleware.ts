import type { PrismaClient } from '@prisma/client';
import type { RequestHandler } from 'express';
import {
  findValidSession,
  getClearSessionCookieOptions,
} from '../services/auth/session.service.js';
import { unauthorized } from '../utils/errors.js';

export interface AuthMiddlewareConfig {
  cookieName: string;
  sessionSecret: string;
  nodeEnv: 'development' | 'test' | 'production';
}

/**
 * Verifies the HTTP-only session cookie against hashed DB sessions.
 * Attaches req.auth when valid; rejects with HTTP 401 otherwise.
 */
export function createRequireAuth(
  prisma: PrismaClient,
  config: AuthMiddlewareConfig,
): RequestHandler {
  return async (req, res, next) => {
    const rawToken = req.cookies?.[config.cookieName];
    if (typeof rawToken !== 'string' || rawToken.length === 0) {
      return next(unauthorized('Authentication required.'));
    }

    const valid = await findValidSession(prisma, rawToken, config.sessionSecret);
    if (!valid) {
      res.clearCookie(config.cookieName, getClearSessionCookieOptions(config.nodeEnv));
      return next(unauthorized('Session is invalid or expired.'));
    }

    req.auth = {
      user: valid.user,
      sessionId: valid.sessionId,
      rawToken,
    };

    return next();
  };
}
