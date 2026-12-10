import type { RequestHandler } from 'express';
import { forbidden } from '../utils/errors.js';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export interface CsrfConfig {
  allowedOrigin: string;
}

/**
 * Defense-in-depth CSRF protection beyond SameSite=Lax:
 * 1. If Origin or Referer is present on any mutating request, it must match WEB_ORIGIN
 *    (this also rejects `Origin: null` and malformed referers).
 * 2. All mutating requests (including login/registration) must include either a matching
 *    Origin header or the custom `X-CSRF-Protection: 1` header.
 */
export function createCsrfMiddleware(config: CsrfConfig): RequestHandler {
  return (req, _res, next) => {
    if (!MUTATING_METHODS.has(req.method.toUpperCase())) {
      return next();
    }

    const origin = req.get('origin');
    const referer = req.get('referer');

    if (origin !== undefined) {
      if (origin !== config.allowedOrigin) {
        return next(forbidden('Cross-origin request rejected.', 'CSRF_ORIGIN_MISMATCH'));
      }
    } else if (referer !== undefined) {
      try {
        const refererOrigin = new URL(referer).origin;
        if (refererOrigin !== config.allowedOrigin) {
          return next(forbidden('Cross-origin referer rejected.', 'CSRF_ORIGIN_MISMATCH'));
        }
      } catch {
        return next(forbidden('Invalid referer header.', 'CSRF_ORIGIN_MISMATCH'));
      }
    }

    const hasMatchingOrigin = origin === config.allowedOrigin;
    const hasCustomCsrfHeader = req.get('x-csrf-protection') === '1';

    if (!hasMatchingOrigin && !hasCustomCsrfHeader) {
      return next(forbidden('Missing CSRF verification header.', 'CSRF_HEADER_REQUIRED'));
    }

    return next();
  };
}
