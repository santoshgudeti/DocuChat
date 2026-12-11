import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { AppError, badRequest } from '../../utils/errors.js';

const PDF_MAGIC_HEADER = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]); // "%PDF-"
export const TEMP_DIR_NAME = '_tmp';

export interface StorageUnlinkResult {
  removed: boolean;
  wasMissing: boolean;
}

export interface StorageBackend {
  storeStagedFile?: (stagedFilePath: string, storageKey: string) => Promise<void>;
  unlinkStorageKey(storageKey: string): Promise<StorageUnlinkResult>;
  removeEmptyDocumentDir(userId: string, documentId: string): Promise<void>;
  readStorageKeyBytes?: (storageKey: string, maxBytes?: number) => Promise<Uint8Array>;
}

export interface FileMoveOps {
  rename: (oldPath: string, newPath: string) => Promise<void>;
  copyToPartAndSync: (stagedPath: string, partPath: string) => Promise<void>;
  chmod: (targetPath: string, mode: number) => Promise<void>;
}

const defaultFileMoveOps: FileMoveOps = {
  rename: (oldPath, newPath) => fs.rename(oldPath, newPath),
  async copyToPartAndSync(stagedPath: string, partPath: string): Promise<void> {
    await pipeline(
      createReadStream(stagedPath),
      createWriteStream(partPath, { mode: 0o600, flags: 'w' }),
    );
    const partHandle = await fs.open(partPath, 'r+');
    try {
      await partHandle.sync();
    } finally {
      await partHandle.close();
    }
  },
  chmod: (targetPath, mode) => fs.chmod(targetPath, mode),
};

/**
 * Ensures private storage root and staging directory exist with owner-only permissions (0o700).
 */
export async function ensureStorageDirectories(storageRoot: string): Promise<void> {
  const canonicalRoot = path.resolve(storageRoot);
  await fs.mkdir(canonicalRoot, { recursive: true, mode: 0o700 });
  await fs.mkdir(path.join(canonicalRoot, TEMP_DIR_NAME), { recursive: true, mode: 0o700 });
}

/**
 * Validates that a relative storage key has no traversal, absolute prefix, or backslash segments.
 */
export function validateStorageKeySegments(storageKey: string): string[] {
  if (!storageKey || storageKey.includes('\0') || storageKey.includes('\\')) {
    throw badRequest('Invalid storage key.', undefined, 'INVALID_STORAGE_PATH');
  }
  if (storageKey.startsWith('/') || /^[A-Za-z]:/.test(storageKey)) {
    throw badRequest('Invalid storage key.', undefined, 'INVALID_STORAGE_PATH');
  }

  const segments = storageKey.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw badRequest('Invalid storage key.', undefined, 'INVALID_STORAGE_PATH');
  }

  return segments;
}

/**
 * Resolves a storage key strictly inside storageRoot, blocking path traversal and malformed keys.
 *
 * Security assumptions:
 * - STORAGE_ROOT resides outside public web directories with owner-only permissions (0o700).
 * - Storage keys are server-generated UUID paths, so users cannot plant symlinks inside STORAGE_ROOT.
 */
export function resolveStoragePath(storageRoot: string, storageKey: string): string {
  const segments = validateStorageKeySegments(storageKey);

  const canonicalRoot = path.resolve(storageRoot);
  const resolved = path.resolve(canonicalRoot, ...segments);

  if (!resolved.startsWith(canonicalRoot + path.sep)) {
    throw badRequest('Storage path escapes storage root.', undefined, 'INVALID_STORAGE_PATH');
  }

  return resolved;
}

export function buildVersionStorageKey(
  userId: string,
  documentId: string,
  versionId: string,
): string {
  return `${userId}/${documentId}/${versionId}-${randomUUID()}.pdf`;
}

/**
 * Sanitizes a browser-supplied filename for display metadata only (never used for disk paths).
 */
export function sanitizeOriginalFilename(rawName: string): string {
  const base = path.win32.basename(path.posix.basename(rawName ?? ''));
  const cleaned = base
    .replace(/[\x00-\x1f\x7f"<>|:*?\\/]/g, '_')
    .trim()
    .slice(0, 180);
  return cleaned.length > 0 ? cleaned : 'document.pdf';
}

/**
 * Validates file size, checks %PDF- magic bytes at offset 0 (ignoring MIME/filename),
 * and computes a streamed SHA-256 content hash.
 */
export async function validateAndHashPdfFile(
  filePath: string,
  maxBytes: number,
): Promise<{ fileSize: number; contentHash: string }> {
  const stat = await fs.stat(filePath);
  if (stat.size <= 0) {
    throw badRequest('Uploaded file is empty.', undefined, 'INVALID_FILE_TYPE');
  }
  if (stat.size > maxBytes) {
    throw new AppError(
      413,
      'FILE_TOO_LARGE',
      `File exceeds the maximum allowed size of ${maxBytes} bytes.`,
    );
  }

  const handle = await fs.open(filePath, 'r');
  try {
    const header = Buffer.alloc(PDF_MAGIC_HEADER.length);
    const { bytesRead } = await handle.read(header, 0, PDF_MAGIC_HEADER.length, 0);
    if (bytesRead < PDF_MAGIC_HEADER.length || !header.equals(PDF_MAGIC_HEADER)) {
      throw badRequest('Uploaded file is not a valid PDF document.', undefined, 'INVALID_FILE_TYPE');
    }
  } finally {
    await handle.close();
  }

  const hash = createHash('sha256');
  await pipeline(createReadStream(filePath), hash);

  return {
    fileSize: stat.size,
    contentHash: hash.digest('hex'),
  };
}

/**
 * Moves a validated temporary upload into permanent private storage.
 * Falls back to .part copy + fsync + atomic rename if EXDEV occurs across filesystems.
 */
export async function moveStagedFileToPermanent(
  stagedPath: string,
  storageRoot: string,
  storageKey: string,
  ops: FileMoveOps = defaultFileMoveOps,
): Promise<string> {
  const targetPath = resolveStoragePath(storageRoot, storageKey);
  await fs.mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });

  try {
    await ops.rename(stagedPath, targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EXDEV') {
      throw err;
    }

    const partPath = `${targetPath}.part`;
    try {
      await ops.copyToPartAndSync(stagedPath, partPath);
      await ops.rename(partPath, targetPath);
      await safeUnlinkPath(stagedPath);
    } catch (copyErr) {
      await safeUnlinkPath(partPath).catch(() => undefined);
      throw copyErr;
    }
  }

  await ops.chmod(targetPath, 0o600).catch(() => undefined);
  return targetPath;
}

export async function safeUnlinkPath(absPath: string): Promise<StorageUnlinkResult> {
  try {
    await fs.unlink(absPath);
    return { removed: true, wasMissing: false };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { removed: true, wasMissing: true };
    }
    throw err;
  }
}

async function rmdirIfEmptySafe(absDir: string): Promise<void> {
  try {
    await fs.rmdir(absDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') {
      throw err;
    }
  }
}

/**
 * Best-effort removes empty <userId>/<documentId> and <userId> directories inside storageRoot.
 * Never removes non-empty directories and never resolves outside storageRoot.
 */
export async function removeEmptyDocAndUserDirs(
  storageRoot: string,
  userId: string,
  documentId: string,
): Promise<void> {
  const docDir = resolveStoragePath(storageRoot, `${userId}/${documentId}`);
  const userDir = resolveStoragePath(storageRoot, userId);
  await rmdirIfEmptySafe(docDir);
  await rmdirIfEmptySafe(userDir);
}

/**
 * Validates loaded PDF bytes against non-empty size bounds and the %PDF- magic header.
 */
export function assertValidPdfBuffer(bytes: Uint8Array, maxBytes?: number): void {
  if (bytes.byteLength <= 0) {
    throw badRequest('Stored file is empty.', undefined, 'INVALID_FILE_TYPE');
  }
  if (maxBytes !== undefined && bytes.byteLength > maxBytes) {
    throw new AppError(
      413,
      'FILE_TOO_LARGE',
      `File exceeds the maximum allowed size of ${maxBytes} bytes.`,
    );
  }
  if (bytes.byteLength < PDF_MAGIC_HEADER.length) {
    throw badRequest('Stored file is not a valid PDF document.', undefined, 'INVALID_FILE_TYPE');
  }
  for (let i = 0; i < PDF_MAGIC_HEADER.length; i += 1) {
    if (bytes[i] !== PDF_MAGIC_HEADER[i]) {
      throw badRequest('Stored file is not a valid PDF document.', undefined, 'INVALID_FILE_TYPE');
    }
  }
}

export async function readStorageFileBytes(
  storageRoot: string,
  storageKey: string,
  maxBytes?: number,
): Promise<Uint8Array> {
  const targetPath = resolveStoragePath(storageRoot, storageKey);
  const handle = await fs.open(targetPath, 'r');
  try {
    const stat = await handle.stat();
    if (stat.size <= 0) {
      throw badRequest('Stored file is empty.', undefined, 'INVALID_FILE_TYPE');
    }
    if (maxBytes !== undefined && stat.size > maxBytes) {
      throw new AppError(
        413,
        'FILE_TOO_LARGE',
        `File exceeds the maximum allowed size of ${maxBytes} bytes.`,
      );
    }

    const buffer = await handle.readFile();
    const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    assertValidPdfBuffer(bytes, maxBytes);
    return bytes;
  } finally {
    await handle.close();
  }
}

export function createLocalStorageBackend(storageRoot: string): StorageBackend {
  const canonicalRoot = path.resolve(storageRoot);

  return {
    async storeStagedFile(stagedFilePath: string, storageKey: string): Promise<void> {
      await moveStagedFileToPermanent(stagedFilePath, canonicalRoot, storageKey);
    },

    async unlinkStorageKey(storageKey: string): Promise<StorageUnlinkResult> {
      const target = resolveStoragePath(canonicalRoot, storageKey);
      return safeUnlinkPath(target);
    },

    async removeEmptyDocumentDir(userId: string, documentId: string): Promise<void> {
      await removeEmptyDocAndUserDirs(canonicalRoot, userId, documentId);
    },

    async readStorageKeyBytes(storageKey: string, maxBytes?: number): Promise<Uint8Array> {
      return readStorageFileBytes(canonicalRoot, storageKey, maxBytes);
    },
  };
}
