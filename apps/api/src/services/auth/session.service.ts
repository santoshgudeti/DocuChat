import { createHmac, randomBytes } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import type { CookieOptions } from 'express';
import type { UserDto } from '@docuchat/shared';

const LAST_USED_REFRESH_MS = 5 * 60 * 1000;

export function generateSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashSessionToken(rawToken: string, secret: string): string {
  return createHmac('sha256', secret).update(rawToken).digest('hex');
}

export function getSessionCookieOptions(
  nodeEnv: 'development' | 'test' | 'production',
  ttlHours: number,
): CookieOptions {
  return {
    httpOnly: true,
    secure: nodeEnv === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: ttlHours * 60 * 60 * 1000,
  };
}

export function getClearSessionCookieOptions(
  nodeEnv: 'development' | 'test' | 'production',
): CookieOptions {
  return {
    httpOnly: true,
    secure: nodeEnv === 'production',
    sameSite: 'lax',
    path: '/',
  };
}

export async function createSession(
  prisma: PrismaClient,
  userId: string,
  secret: string,
  ttlHours: number,
): Promise<{ sessionId: string; rawToken: string; expiresAt: Date }> {
  const rawToken = generateSessionToken();
  const tokenHash = hashSessionToken(rawToken, secret);
  const expiresAt = new Date(Date.now() + ttlHours * 60 * 60 * 1000);

  const session = await prisma.session.create({
    data: {
      userId,
      tokenHash,
      expiresAt,
    },
    select: {
      id: true,
      expiresAt: true,
    },
  });

  return { sessionId: session.id, rawToken, expiresAt: session.expiresAt };
}

export async function findValidSession(
  prisma: PrismaClient,
  rawToken: string,
  secret: string,
): Promise<{ sessionId: string; user: UserDto } | null> {
  if (!rawToken) {
    return null;
  }

  const tokenHash = hashSessionToken(rawToken, secret);
  const session = await prisma.session.findUnique({
    where: { tokenHash },
    include: {
      user: {
        select: {
          id: true,
          email: true,
          name: true,
          createdAt: true,
        },
      },
    },
  });

  if (!session) {
    return null;
  }

  const now = new Date();
  if (session.expiresAt <= now) {
    await prisma.session.deleteMany({ where: { id: session.id } });
    return null;
  }

  if (now.getTime() - session.lastUsedAt.getTime() > LAST_USED_REFRESH_MS) {
    const updated = await prisma.session.updateMany({
      where: {
        id: session.id,
        expiresAt: { gt: now },
      },
      data: { lastUsedAt: now },
    });

    if (updated.count === 0) {
      return null;
    }
  }

  return {
    sessionId: session.id,
    user: {
      id: session.user.id,
      email: session.user.email,
      name: session.user.name,
      createdAt: session.user.createdAt.toISOString(),
    },
  };
}

export async function revokeSessionByToken(
  prisma: PrismaClient,
  rawToken: string,
  secret: string,
): Promise<void> {
  if (!rawToken) {
    return;
  }
  const tokenHash = hashSessionToken(rawToken, secret);
  await prisma.session.deleteMany({ where: { tokenHash } });
}
