import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { AppError } from '../../utils/errors.js';
import type { StorageBackend } from '../storage/local-storage.service.js';

export type PdfExtractionErrorCode =
  | 'MISSING_SOURCE_FILE'
  | 'INVALID_PDF'
  | 'CORRUPT_PDF'
  | 'ENCRYPTED_PDF'
  | 'EMPTY_OR_SCANNED_PDF'
  | 'PAGE_LIMIT_EXCEEDED'
  | 'CHAR_LIMIT_EXCEEDED'
  | 'CHUNK_LIMIT_EXCEEDED'
  | 'EXTRACTION_TIMEOUT'
  | 'EXTRACTION_ABORTED';

export class PdfExtractionError extends Error {
  readonly code: PdfExtractionErrorCode;
  readonly retryable: boolean;

  constructor(code: PdfExtractionErrorCode, message: string, retryable = false) {
    super(message);
    this.name = 'PdfExtractionError';
    this.code = code;
    this.retryable = retryable;
  }
}

export interface ExtractedPage {
  pageNumber: number;
  text: string;
  hasTable: boolean;
  charCount: number;
}

export interface ExtractedPdfResult {
  pageCount: number;
  totalChars: number;
  pages: ExtractedPage[];
}

export interface PdfJsPageLike {
  getTextContent(): Promise<{ items: Array<unknown> }>;
  cleanup(resetStats?: boolean): boolean | void;
}

export interface PdfJsDocumentLike {
  numPages: number;
  getPage(pageNumber: number): Promise<PdfJsPageLike>;
  cleanup?(keepLoadedFonts?: boolean): Promise<unknown>;
  destroy?(): Promise<void> | void;
}

export interface PdfJsLoadingTaskLike {
  promise: Promise<PdfJsDocumentLike>;
  destroy(): Promise<void>;
}

export type PdfJsGetDocumentFn = (params: {
  data: Uint8Array;
  disableFontFace: boolean;
  isEvalSupported: boolean;
  useSystemFonts: boolean;
  verbosity: number;
}) => PdfJsLoadingTaskLike;

export interface ExtractPdfOptions {
  storage: StorageBackend;
  storageKey: string;
  maxBytes?: number;
  maxPages: number;
  maxExtractedChars: number;
  timeoutMs: number;
  signal?: AbortSignal;
  getDocumentFn?: PdfJsGetDocumentFn;
}

interface RawLine {
  y: number;
  endX: number;
  cells: string[];
  hadBlankGapBefore: boolean;
}

const SAME_LINE_Y_TOLERANCE = 3;
const COLUMN_GAP_THRESHOLD = 18;
const PARAGRAPH_Y_GAP_THRESHOLD = 16;

function sanitizeTextFragment(raw: string): string {
  // Strip NUL bytes (rejected by PostgreSQL UTF-8 TEXT) and unsafe C0 control chars.
  return raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}

function appendWithinCell(existing: string, fragment: string, horizontalGap: number): string {
  if (!existing) return fragment;
  if (!fragment) return existing;
  if (
    horizontalGap > 1.5 &&
    !/\s$/.test(existing) &&
    !/^\s/.test(fragment)
  ) {
    return `${existing} ${fragment}`;
  }
  return `${existing}${fragment}`;
}

function isTableRunCandidate(cells: string[]): boolean {
  return cells.length >= 2 && cells.every((cell) => cell.length > 0);
}

/**
 * Formats PDF.js text items strictly in stream order with lightweight line breaks
 * and best-effort table row normalization (consecutive multi-column runs).
 */
export function formatPdfPageItems(items: ReadonlyArray<unknown>): {
  text: string;
  hasTable: boolean;
} {
  const lines: RawLine[] = [];
  let currentLine: RawLine | null = null;
  let lastY: number | null = null;
  let prevHadEol = false;

  for (const item of items) {
    if (!item || typeof item !== 'object' || !('str' in item)) {
      continue;
    }

    const typed = item as {
      str?: unknown;
      transform?: unknown;
      width?: unknown;
      hasEOL?: unknown;
    };

    const fragment = sanitizeTextFragment(typeof typed.str === 'string' ? typed.str : '');
    const transform = Array.isArray(typed.transform) ? typed.transform : [];
    const x = Number(transform[4] ?? 0);
    const y = Number(transform[5] ?? 0);
    const width = Math.max(0, Number(typed.width ?? 0));
    const hasEol = typed.hasEOL === true;

    const trimmedNonEmpty = fragment.trim().length > 0;
    const sameVisualLine =
      currentLine !== null &&
      !prevHadEol &&
      Math.abs(y - currentLine.y) <= SAME_LINE_Y_TOLERANCE;

    if (!sameVisualLine) {
      if (currentLine) {
        lines.push(currentLine);
        lastY = currentLine.y;
      }

      if (trimmedNonEmpty) {
        const hadBlankGapBefore: boolean =
          lastY !== null && Math.abs(lastY - y) > PARAGRAPH_Y_GAP_THRESHOLD;
        currentLine = {
          y,
          endX: x + width,
          cells: [fragment.trim()],
          hadBlankGapBefore,
        };
      } else {
        currentLine = null;
        if (hasEol && lastY !== null) {
          // Preserve explicit empty EOL spacing on next non-empty line
          lastY = y;
        }
      }
      prevHadEol = hasEol;
      continue;
    }

    if (trimmedNonEmpty && currentLine) {
      const gap = x - currentLine.endX;
      if (gap >= COLUMN_GAP_THRESHOLD) {
        currentLine.cells.push(fragment.trim());
      } else {
        const lastIdx = currentLine.cells.length - 1;
        currentLine.cells[lastIdx] = appendWithinCell(
          currentLine.cells[lastIdx] ?? '',
          fragment.trim(),
          gap,
        );
      }
      currentLine.endX = Math.max(currentLine.endX, x + width);
    }

    prevHadEol = hasEol;
  }

  if (currentLine) {
    lines.push(currentLine);
  }

  const normalizedLines = lines
    .map((line) => ({
      cells: line.cells.map((cell) => cell.trim()).filter((cell) => cell.length > 0),
      hadBlankGapBefore: line.hadBlankGapBefore,
    }))
    .filter((line) => line.cells.length > 0);

  if (normalizedLines.length === 0) {
    return { text: '', hasTable: false };
  }

  const outputParts: string[] = [];
  let hasTable = false;
  let index = 0;

  while (index < normalizedLines.length) {
    const current = normalizedLines[index]!;

    if (isTableRunCandidate(current.cells) && current.cells.length <= 12) {
      let end = index + 1;
      let minCols = current.cells.length;
      let maxCols = current.cells.length;

      while (end < normalizedLines.length) {
        const next = normalizedLines[end]!;
        if (!isTableRunCandidate(next.cells) || next.cells.length > 12) {
          break;
        }
        const nextMin = Math.min(minCols, next.cells.length);
        const nextMax = Math.max(maxCols, next.cells.length);
        if (nextMax - nextMin > 1) {
          break;
        }
        minCols = nextMin;
        maxCols = nextMax;
        end += 1;
      }

      if (end - index >= 2) {
        hasTable = true;
        if (outputParts.length > 0 && outputParts[outputParts.length - 1] !== '') {
          outputParts.push('');
        }
        for (let rowIdx = index; rowIdx < end; rowIdx += 1) {
          const rowCells = normalizedLines[rowIdx]!.cells;
          outputParts.push(`| ${rowCells.join(' | ')} |`);
        }
        outputParts.push('');
        index = end;
        continue;
      }
    }

    if (current.hadBlankGapBefore && outputParts.length > 0 && outputParts[outputParts.length - 1] !== '') {
      outputParts.push('');
    }
    outputParts.push(current.cells.join(' '));
    index += 1;
  }

  const text = outputParts
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { text, hasTable };
}

function defaultGetDocument(params: {
  data: Uint8Array;
  disableFontFace: boolean;
  isEvalSupported: boolean;
  useSystemFonts: boolean;
  verbosity: number;
}): PdfJsLoadingTaskLike {
  return pdfjsLib.getDocument(params) as unknown as PdfJsLoadingTaskLike;
}

function classifyPdfJsError(err: unknown): Error {
  if (err instanceof PdfExtractionError) {
    return err;
  }

  if (err instanceof AppError) {
    if (err.code === 'INVALID_STORAGE_PATH') {
      return err;
    }
    if (err.code === 'INVALID_FILE_TYPE' || err.code === 'FILE_TOO_LARGE') {
      return new PdfExtractionError('INVALID_PDF', err.message, false);
    }
    return new PdfExtractionError('CORRUPT_PDF', 'Stored PDF could not be read.', false);
  }

  const errorName =
    err && typeof err === 'object' && 'name' in err
      ? String((err as { name?: unknown }).name)
      : '';

  if (errorName === 'PasswordException') {
    return new PdfExtractionError(
      'ENCRYPTED_PDF',
      'Encrypted or password-protected PDFs are not supported.',
      false,
    );
  }

  if (
    errorName === 'InvalidPDFException' ||
    errorName === 'FormatError' ||
    errorName === 'MissingPDFException' ||
    errorName === 'UnknownErrorException'
  ) {
    return new PdfExtractionError(
      'CORRUPT_PDF',
      'The uploaded PDF appears corrupt or unreadable.',
      false,
    );
  }

  return new PdfExtractionError(
    'CORRUPT_PDF',
    'The uploaded PDF could not be parsed.',
    false,
  );
}

async function runWithAbortSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  getAbortError: () => PdfExtractionError,
): Promise<T> {
  if (signal.aborted) {
    throw getAbortError();
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(getAbortError());
    };

    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };

    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (err) => {
        cleanup();
        reject(err);
      },
    );
  });
}

/**
 * Extracts text page-by-page from private storage through StorageBackend only.
 * Enforces page, character, and timeout limits and always cleans PDF.js resources in finally blocks.
 */
export async function extractPdfFromStorage(
  options: ExtractPdfOptions,
): Promise<ExtractedPdfResult> {
  if (options.maxPages <= 0 || options.maxExtractedChars <= 0 || options.timeoutMs <= 0) {
    throw new Error('maxPages, maxExtractedChars, and timeoutMs must be positive numbers.');
  }

  if (!options.storage.readStorageKeyBytes) {
    throw new Error('StorageBackend must implement readStorageKeyBytes for PDF extraction.');
  }

  const abortController = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => abortController.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      throw new PdfExtractionError('EXTRACTION_ABORTED', 'PDF extraction was aborted.', false);
    }
    options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    abortController.abort();
  }, options.timeoutMs);
  timeoutHandle.unref?.();

  const makeAbortError = () =>
    timedOut
      ? new PdfExtractionError(
          'EXTRACTION_TIMEOUT',
          'PDF extraction exceeded the maximum processing time limit.',
          false,
        )
      : new PdfExtractionError('EXTRACTION_ABORTED', 'PDF extraction was aborted.', false);

  let loadingTask: PdfJsLoadingTaskLike | null = null;
  let pdfDocument: PdfJsDocumentLike | null = null;

  try {
    let pdfBytes: Uint8Array;
    try {
      pdfBytes = await runWithAbortSignal(
        options.storage.readStorageKeyBytes(options.storageKey, options.maxBytes),
        abortController.signal,
        makeAbortError,
      );
    } catch (err) {
      if (err instanceof PdfExtractionError) {
        throw err;
      }
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new PdfExtractionError(
          'MISSING_SOURCE_FILE',
          'Stored PDF file is missing from private storage.',
          false,
        );
      }
      throw classifyPdfJsError(err);
    }

    const getDocument = options.getDocumentFn ?? defaultGetDocument;
    loadingTask = getDocument({
      data: pdfBytes,
      disableFontFace: true,
      isEvalSupported: false,
      useSystemFonts: false,
      verbosity: pdfjsLib.VerbosityLevel.ERRORS,
    });

    pdfDocument = await runWithAbortSignal(loadingTask.promise, abortController.signal, makeAbortError);

    const pageCount = pdfDocument.numPages;
    if (!Number.isInteger(pageCount) || pageCount <= 0) {
      throw new PdfExtractionError(
        'EMPTY_OR_SCANNED_PDF',
        'PDF document contains no readable pages.',
        false,
      );
    }

    if (pageCount > options.maxPages) {
      throw new PdfExtractionError(
        'PAGE_LIMIT_EXCEEDED',
        `PDF has ${pageCount} pages, which exceeds the limit of ${options.maxPages} pages.`,
        false,
      );
    }

    const pages: ExtractedPage[] = [];
    let totalChars = 0;
    let totalNonWhitespaceChars = 0;

    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      if (abortController.signal.aborted) {
        throw makeAbortError();
      }

      const page = await runWithAbortSignal(
        pdfDocument.getPage(pageNumber),
        abortController.signal,
        makeAbortError,
      );

      try {
        const textContent = await runWithAbortSignal(
          page.getTextContent(),
          abortController.signal,
          makeAbortError,
        );

        const formatted = formatPdfPageItems(textContent.items);
        totalChars += formatted.text.length;
        if (totalChars > options.maxExtractedChars) {
          throw new PdfExtractionError(
            'CHAR_LIMIT_EXCEEDED',
            `Extracted text exceeds the limit of ${options.maxExtractedChars} characters.`,
            false,
          );
        }

        const nonWhitespace = formatted.text.replace(/\s+/g, '').length;
        totalNonWhitespaceChars += nonWhitespace;

        pages.push({
          pageNumber,
          text: formatted.text,
          hasTable: formatted.hasTable,
          charCount: formatted.text.length,
        });
      } finally {
        try {
          page.cleanup();
        } catch {
          // Best-effort per-page cleanup
        }
      }
    }

    if (totalNonWhitespaceChars === 0) {
      throw new PdfExtractionError(
        'EMPTY_OR_SCANNED_PDF',
        'No selectable text could be extracted from this PDF. Empty or scanned image-only PDFs without OCR are not supported.',
        false,
      );
    }

    return {
      pageCount,
      totalChars,
      pages,
    };
  } catch (err) {
    throw classifyPdfJsError(err);
  } finally {
    clearTimeout(timeoutHandle);
    if (options.signal) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
    if (pdfDocument?.cleanup) {
      await Promise.resolve(pdfDocument.cleanup()).catch(() => undefined);
    }
    if (pdfDocument?.destroy) {
      await Promise.resolve(pdfDocument.destroy()).catch(() => undefined);
    }
    if (loadingTask) {
      await loadingTask.destroy().catch(() => undefined);
    }
  }
}
