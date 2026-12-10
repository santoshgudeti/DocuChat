import type { RequestHandler } from 'express';
import { forbidden } from '../utils/errors.js';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export interface CsrfConfig {
  allowedOrigin: string;
  cookieName: string;
}

/**
 * Defense-in-depth CSRF protection beyond SameSite=Lax:
 * 1. If Origin or Referer is present on a mutating request, it must match WEB_ORIGIN.
 * 2. If a session cookie is attached to a mutating request without a matching Origin header,
 *    require the custom X-CSRF-Protection: 1 header (which cross-site HTML forms cannot set).
 */
export function createCsrfMiddleware(config: CsrfConfig): RequestHandler {
  return (req, _res, next) => {
    if (!MUTATING_METHODS.has(req.method.toUpperCase())) {
      return next();
    }

    const origin = req.get('origin');
    const referer = req.get('referer');

    if (origin) {
      if (origin !== config.allowedOrigin) {
        return next(forbidden('Cross-origin request rejected.', 'CSRF_ORIGIN_MISMATCH'));
      }
    } else if (referer) {
      try {
        const refererOrigin = new URL(referer).origin;
        if (refererOrigin !== config.allowedOrigin) {
          return next(forbidden('Cross-origin referer rejected.', 'CSRF_ORIGIN_MISMATCH'));
        }
      } catch {
        return next(forbidden('Invalid referer header.', 'CSRF_ORIGIN_MISMATCH'));
      }
    }

    const hasSessionCookie = Boolean(req.cookies?.[config.cookieName]);
    const hasCustomCsrfHeader = req.get('x-csrf-protection') === '1';

    if (hasSessionCookie && origin !== config.allowedOrigin && !hasCustomCsrfHeader) {
      return next(forbidden('Missing CSRF verification header.', 'CSRF_HEADER_REQUIRED'));
    }

    return next();
  };
}
