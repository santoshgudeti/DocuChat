import type { ErrorRequestHandler } from 'express';
import type { ApiErrorResponse } from '@docuchat/shared';
import multer from 'multer';
import { ZodError } from 'zod';
import { AppError } from '../utils/errors.js';

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof AppError) {
    const body: ApiErrorResponse = {
      error: {
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      },
    };
    res.status(err.statusCode).json(body);
    return;
  }

  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      const body: ApiErrorResponse = {
        error: {
          code: 'FILE_TOO_LARGE',
          message: 'Uploaded file exceeds the maximum allowed size.',
        },
      };
      res.status(413).json(body);
      return;
    }

    const body: ApiErrorResponse = {
      error: {
        code: 'INVALID_UPLOAD',
        message: err.message || 'Invalid multipart file upload.',
      },
    };
    res.status(400).json(body);
    return;
  }

  if (err instanceof ZodError) {
    const body: ApiErrorResponse = {
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid request input.',
        details: err.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      },
    };
    res.status(400).json(body);
    return;
  }

  if (err instanceof SyntaxError && 'status' in err && (err as { status?: number }).status === 400) {
    const body: ApiErrorResponse = {
      error: {
        code: 'INVALID_JSON',
        message: 'Malformed JSON request body.',
      },
    };
    res.status(400).json(body);
    return;
  }

  if (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: string }).code === 'ENOENT'
  ) {
    const body: ApiErrorResponse = {
      error: {
        code: 'NOT_FOUND',
        message: 'Stored file not found.',
      },
    };
    res.status(404).json(body);
    return;
  }

  const safeMessage = err instanceof Error ? err.message : 'Unknown error';
  console.error('Unhandled API error:', safeMessage);

  const body: ApiErrorResponse = {
    error: {
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred.',
    },
  };
  res.status(500).json(body);
};
