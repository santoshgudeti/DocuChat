import fs from 'node:fs/promises';
import { AppError } from '../../utils/errors.js';
import {
  assertValidPdfBuffer,
  safeUnlinkPath,
  validateStorageKeySegments,
  type StorageBackend,
  type StorageUnlinkResult,
} from './local-storage.service.js';

export interface SupabaseStorageConfig {
  url: string;
  serviceRoleKey: string;
  bucket: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_SUPABASE_TIMEOUT_MS = 30_000;

function buildAuthHeaders(serviceRoleKey: string): Record<string, string> {
  // Modern Supabase sb_secret_* keys are not JWTs and must use the apikey header only.
  if (serviceRoleKey.startsWith('sb_secret_')) {
    return { apikey: serviceRoleKey };
  }
  return {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
  };
}

function buildObjectUrl(baseUrl: string, bucket: string, storageKey: string): string {
  const segments = validateStorageKeySegments(storageKey);
  const encodedKey = segments.map((segment) => encodeURIComponent(segment)).join('/');
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  return `${normalizedBase}/storage/v1/object/${encodeURIComponent(bucket)}/${encodedKey}`;
}

function makeEnoentError(message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = 'ENOENT';
  return err;
}

async function isSupabaseNotFound(response: Response): Promise<boolean> {
  if (response.status === 404) {
    return true;
  }
  if (response.status !== 400) {
    return false;
  }

  const bodyText = await response.text().catch(() => '');
  return /not_found|"statusCode"\s*:\s*"?404"?|Object not found/i.test(bodyText);
}

async function readResponseBytesBounded(
  response: Response,
  maxBytes?: number,
): Promise<Uint8Array> {
  const contentLengthHeader = response.headers.get('content-length');
  if (maxBytes !== undefined && contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new AppError(
        413,
        'FILE_TOO_LARGE',
        `File exceeds the maximum allowed size of ${maxBytes} bytes.`,
      );
    }
  }

  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    assertValidPdfBuffer(buf, maxBytes);
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (maxBytes !== undefined && totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new AppError(
          413,
          'FILE_TOO_LARGE',
          `File exceeds the maximum allowed size of ${maxBytes} bytes.`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  assertValidPdfBuffer(combined, maxBytes);
  return combined;
}

/**
 * Private Supabase Storage REST backend backed by node fetch.
 * Stores PDFs strictly server-side using secret/service_role credentials against a private bucket.
 */
export function createSupabaseStorageBackend(config: SupabaseStorageConfig): StorageBackend {
  const timeoutMs = config.timeoutMs ?? DEFAULT_SUPABASE_TIMEOUT_MS;
  const fetchFn = config.fetchImpl ?? fetch;
  const authHeaders = buildAuthHeaders(config.serviceRoleKey);

  return {
    async storeStagedFile(stagedFilePath: string, storageKey: string): Promise<void> {
      const objectUrl = buildObjectUrl(config.url, config.bucket, storageKey);
      const fileBuffer = await fs.readFile(stagedFilePath);
      const uploadBytes = new Uint8Array(fileBuffer.byteLength);
      uploadBytes.set(fileBuffer);

      const response = await fetchFn(objectUrl, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'content-type': 'application/pdf',
          'x-upsert': 'false',
        },
        body: uploadBytes,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        throw new Error(`Supabase Storage upload failed with HTTP ${response.status}.`);
      }

      await safeUnlinkPath(stagedFilePath).catch(() => undefined);
    },

    async unlinkStorageKey(storageKey: string): Promise<StorageUnlinkResult> {
      const objectUrl = buildObjectUrl(config.url, config.bucket, storageKey);
      const response = await fetchFn(objectUrl, {
        method: 'DELETE',
        headers: authHeaders,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (await isSupabaseNotFound(response)) {
        return { removed: true, wasMissing: true };
      }

      if (!response.ok) {
        throw new Error(`Supabase Storage delete failed with HTTP ${response.status}.`);
      }

      return { removed: true, wasMissing: false };
    },

    async removeEmptyDocumentDir(): Promise<void> {
      // Object storage does not allocate local subdirectories.
    },

    async readStorageKeyBytes(storageKey: string, maxBytes?: number): Promise<Uint8Array> {
      const objectUrl = buildObjectUrl(config.url, config.bucket, storageKey);
      const response = await fetchFn(objectUrl, {
        method: 'GET',
        headers: authHeaders,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (await isSupabaseNotFound(response)) {
        throw makeEnoentError('Stored PDF file is missing from remote private storage.');
      }

      if (!response.ok) {
        throw new Error(`Supabase Storage download failed with HTTP ${response.status}.`);
      }

      return readResponseBytesBounded(response, maxBytes);
    },
  };
}
