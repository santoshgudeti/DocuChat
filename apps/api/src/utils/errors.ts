export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function badRequest(message: string, details?: unknown, code = 'BAD_REQUEST'): AppError {
  return new AppError(400, code, message, details);
}

export function unauthorized(message = 'Authentication required.', code = 'UNAUTHORIZED'): AppError {
  return new AppError(401, code, message);
}

export function forbidden(message = 'Forbidden.', code = 'FORBIDDEN'): AppError {
  return new AppError(403, code, message);
}

export function notFound(message = 'Resource not found.', code = 'NOT_FOUND'): AppError {
  return new AppError(404, code, message);
}

export function conflict(message: string, code = 'CONFLICT'): AppError {
  return new AppError(409, code, message);
}

/**
 * Redacts host filesystem paths (Windows drive paths and POSIX paths) from error messages
 * so ordinary logs and persisted diagnostics retain error codes/classification without leaking server paths.
 */
export function sanitizeErrorForLog(err: unknown): string {
  if (!(err instanceof Error)) {
    return 'Unknown error';
  }

  const errno = err as NodeJS.ErrnoException;
  const redactedMessage = err.message
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^:\s/@]+):([^@\s/]+)@/gi, '$1<redacted>@')
    .replace(/([?&](?:key|api_key|token|secret|password)=)[^&\s'"]+/gi, '$1<redacted>')
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, '<redacted-key>')
    .replace(/[A-Za-z]:\\[^\s'",;)]+/g, '<path>')
    .replace(/(^|\s)\/[^\s'",;)]+/g, '$1<path>')
    .trim();

  if (errno.code && errno.syscall) {
    return `${errno.code} during ${errno.syscall}`.slice(0, 300);
  }
  if (errno.code) {
    return `${errno.code}: ${redactedMessage}`.slice(0, 300);
  }
  return redactedMessage.slice(0, 300) || err.name;
}
