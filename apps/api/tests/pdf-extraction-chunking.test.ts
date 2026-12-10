import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseEnv } from '../src/config/env.js';
import {
  DEFAULT_CHUNK_MAX_CHARS,
  DEFAULT_CHUNK_OVERLAP_CHARS,
  DEFAULT_CHUNK_TARGET_CHARS,
  chunkExtractedPages,
} from '../src/services/ingestion/chunker.service.js';
import {
  PdfExtractionError,
  extractPdfFromStorage,
  type PdfJsDocumentLike,
  type PdfJsGetDocumentFn,
  type PdfJsLoadingTaskLike,
  type PdfJsPageLike,
} from '../src/services/ingestion/pdf-extractor.service.js';
import {
  createLocalStorageBackend,
  ensureStorageDirectories,
  resolveStoragePath,
} from '../src/services/storage/local-storage.service.js';

function escapePdfLiteral(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

type PdfLineSpec = string | { text: string; x: number; y: number };

/**
 * Generates a syntactically valid PDF 1.4 binary buffer with exact xref byte offsets
 * so Mozilla PDF.js parses real pages, positioned text lines, tables, and encryption dicts.
 */
function buildSyntheticPdf(
  pages: Array<PdfLineSpec[]>,
  options: { encrypted?: boolean } = {},
): Buffer {
  const objects: Array<{ id: number; body: string }> = [];
  const pageIds: number[] = [];

  // 1 = Catalog, 2 = Pages, 3 = Font
  let nextId = 4;
  for (const lines of pages) {
    const pageId = nextId++;
    const contentId = nextId++;
    pageIds.push(pageId);

    const commands: string[] = ['BT', '/F1 12 Tf'];
    let defaultY = 740;
    for (const line of lines) {
      if (typeof line === 'string') {
        commands.push(`1 0 0 1 72 ${defaultY} Tm (${escapePdfLiteral(line)}) Tj`);
        defaultY -= 18;
      } else {
        commands.push(`1 0 0 1 ${line.x} ${line.y} Tm (${escapePdfLiteral(line.text)}) Tj`);
      }
    }
    commands.push('ET');
    const streamData = commands.join('\n');

    objects.push({
      id: pageId,
      body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`,
    });
    objects.push({
      id: contentId,
      body: `<< /Length ${Buffer.byteLength(streamData, 'latin1')} >>\nstream\n${streamData}\nendstream`,
    });
  }

  let encryptId: number | null = null;
  if (options.encrypted) {
    encryptId = nextId++;
    objects.push({
      id: encryptId,
      body:
        '<< /Filter /Standard /V 1 /R 2 /O <0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF> ' +
        '/U <0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF> /P -4 >>',
    });
  }

  const allObjects = [
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    {
      id: 2,
      body: `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`,
    },
    { id: 3, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
    ...objects,
  ].sort((a, b) => a.id - b.id);

  const chunks: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [0];
  let byteOffset = Buffer.byteLength(chunks[0]!, 'latin1');

  for (const obj of allObjects) {
    const serialized = `${obj.id} 0 obj\n${obj.body}\nendobj\n`;
    offsets[obj.id] = byteOffset;
    chunks.push(serialized);
    byteOffset += Buffer.byteLength(serialized, 'latin1');
  }

  const xrefOffset = byteOffset;
  const totalObjects = allObjects.length + 1;
  chunks.push(`xref\n0 ${totalObjects}\n0000000000 65535 f \n`);
  for (let id = 1; id < totalObjects; id += 1) {
    chunks.push(`${String(offsets[id]!).padStart(10, '0')} 00000 n \n`);
  }

  const encryptRef = encryptId ? ` /Encrypt ${encryptId} 0 R` : '';
  chunks.push(
    `trailer\n<< /Size ${totalObjects} /Root 1 0 R${encryptRef} /ID [<0123456789ABCDEF> <0123456789ABCDEF>] >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  );

  return Buffer.from(chunks.join(''), 'latin1');
}

describe('Phase 3B.1: PDF Extraction, Limits, Resource Cleanup & Page-Aware Chunking', () => {
  const createdRoots: string[] = [];
  let storageRoot = '';
  let storage = createLocalStorageBackend('');

  beforeEach(async () => {
    storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'docuchat-p3b1-'));
    createdRoots.push(storageRoot);
    await ensureStorageDirectories(storageRoot);
    storage = createLocalStorageBackend(storageRoot);
  });

  afterAll(async () => {
    for (const root of createdRoots) {
      await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  async function writeStoredPdf(bytes: Buffer): Promise<string> {
    const userId = randomUUID();
    const docId = randomUUID();
    const versionId = randomUUID();
    const storageKey = `${userId}/${docId}/${versionId}.pdf`;
    const absPath = resolveStoragePath(storageRoot, storageKey);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, bytes);
    return storageKey;
  }

  it('validates bounded ingestion environment configuration settings', () => {
    const defaults = parseEnv({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://docuchat:docuchat_dev_only@localhost:5432/docuchat_test',
      SESSION_TOKEN_SECRET: 'a'.repeat(32),
    });

    expect(defaults.INGEST_MAX_PAGES).toBe(250);
    expect(defaults.INGEST_MAX_CHUNKS).toBe(1500);
    expect(defaults.INGEST_MAX_EXTRACTED_CHARS).toBe(2_000_000);
    expect(defaults.INGEST_JOB_TIMEOUT_MS).toBe(120_000);

    expect(() =>
      parseEnv({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://docuchat:docuchat_dev_only@localhost:5432/docuchat_test',
        SESSION_TOKEN_SECRET: 'a'.repeat(32),
        INGEST_MAX_PAGES: '99999',
      }),
    ).toThrow(/Invalid environment configuration/);

    expect(() =>
      parseEnv({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://docuchat:docuchat_dev_only@localhost:5432/docuchat_test',
        SESSION_TOKEN_SECRET: 'a'.repeat(32),
        INGEST_JOB_TIMEOUT_MS: '50',
      }),
    ).toThrow(/Invalid environment configuration/);
  });

  it('extracts multi-page text with preserved page numbers and best-effort table normalization', async () => {
    const pdfBytes = buildSyntheticPdf([
      [
        { text: 'Quarterly Revenue Report', x: 72, y: 740 },
        { text: 'Quarter', x: 72, y: 690 },
        { text: 'Revenue', x: 240, y: 690 },
        { text: 'Q1 2026', x: 72, y: 672 },
        { text: '$1.2M', x: 240, y: 672 },
      ],
      [
        { text: 'Page two contains follow-up narrative details.', x: 72, y: 740 },
        { text: 'Operational expenses dropped by 12 percent.', x: 72, y: 720 },
      ],
    ]);

    const storageKey = await writeStoredPdf(pdfBytes);
    const result = await extractPdfFromStorage({
      storage,
      storageKey,
      maxPages: 50,
      maxExtractedChars: 100_000,
      timeoutMs: 10_000,
    });

    expect(result.pageCount).toBe(2);
    expect(result.pages).toHaveLength(2);
    expect(result.pages[0]!.pageNumber).toBe(1);
    expect(result.pages[0]!.hasTable).toBe(true);
    expect(result.pages[0]!.text).toContain('Quarterly Revenue Report');
    expect(result.pages[0]!.text).toContain('| Quarter | Revenue |');
    expect(result.pages[0]!.text).toContain('| Q1 2026 | $1.2M |');

    expect(result.pages[1]!.pageNumber).toBe(2);
    expect(result.pages[1]!.hasTable).toBe(false);
    expect(result.pages[1]!.text).toContain('Page two contains follow-up narrative details.');
    expect(result.pages[1]!.text).toContain('Operational expenses dropped by 12 percent.');
  });

  it('produces ordered chunks (~1400 target, <=2000 max, ~200 overlap) with accurate page spans and intact tables', () => {
    const makeSentenceBlock = (prefix: string, repeat: number) =>
      Array.from({ length: repeat }, (_, i) => `${prefix} sentence number ${i + 1} provides context.`).join(' ');

    const pages = [
      {
        pageNumber: 1,
        text: `${makeSentenceBlock('PageOne', 22)}\n\n| Metric | Value |\n| Users | 4500 |\n| ARR | 900k |`,
        hasTable: true,
        charCount: 1500,
      },
      {
        pageNumber: 2,
        text: makeSentenceBlock('PageTwo', 28),
        hasTable: false,
        charCount: 1800,
      },
      {
        pageNumber: 3,
        text: makeSentenceBlock('PageThree', 18),
        hasTable: false,
        charCount: 1000,
      },
    ];

    expect(DEFAULT_CHUNK_TARGET_CHARS).toBe(1400);
    expect(DEFAULT_CHUNK_MAX_CHARS).toBe(2000);
    expect(DEFAULT_CHUNK_OVERLAP_CHARS).toBe(200);

    const chunks = chunkExtractedPages(pages, { maxChunks: 50 });

    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i]!;
      expect(chunk.chunkIndex).toBe(i);
      expect(chunk.content.length).toBeLessThanOrEqual(2000);
      expect(chunk.pageStart).toBeGreaterThanOrEqual(1);
      expect(chunk.pageEnd).toBeGreaterThanOrEqual(chunk.pageStart);
      expect(chunk.metadata.sourcePages.length).toBeGreaterThan(0);
    }

    // Table kept intact in a single chunk rather than split mid-row
    const tableChunk = chunks.find((c) => c.metadata.hasTable);
    expect(tableChunk).toBeDefined();
    expect(tableChunk!.content).toContain('| Metric | Value |\n| Users | 4500 |\n| ARR | 900k |');

    // Narrative boundary carries ~200-char overlap from chunk N into chunk N+1
    const chunkOne = chunks[1]!;
    const chunkTwo = chunks[2]!;
    const tailSnippet = chunkOne.content.slice(-80);
    expect(chunkTwo.content.startsWith(tailSnippet.trim()) || chunkTwo.content.includes(tailSnippet.slice(-40))).toBe(true);
    expect(chunkTwo.pageStart).toBeLessThanOrEqual(chunkOne.pageEnd);
  });

  it('rejects empty and scanned (no-text) PDFs with EMPTY_OR_SCANNED_PDF', async () => {
    const blankPagePdf = buildSyntheticPdf([[]]);
    const blankKey = await writeStoredPdf(blankPagePdf);

    await expect(
      extractPdfFromStorage({
        storage,
        storageKey: blankKey,
        maxPages: 10,
        maxExtractedChars: 10_000,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({
      name: 'PdfExtractionError',
      code: 'EMPTY_OR_SCANNED_PDF',
      retryable: false,
    });

    const whitespaceOnlyPdf = buildSyntheticPdf([[{ text: '    ', x: 72, y: 740 }]]);
    const whitespaceKey = await writeStoredPdf(whitespaceOnlyPdf);

    await expect(
      extractPdfFromStorage({
        storage,
        storageKey: whitespaceKey,
        maxPages: 10,
        maxExtractedChars: 10_000,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({
      code: 'EMPTY_OR_SCANNED_PDF',
      retryable: false,
    });
  });

  it('rejects corrupt and encrypted PDFs as permanent failures and blocks path traversal', async () => {
    const corruptKey = await writeStoredPdf(Buffer.from('%PDF-1.4\ncorrupt binary garbage without catalog', 'utf8'));
    await expect(
      extractPdfFromStorage({
        storage,
        storageKey: corruptKey,
        maxPages: 10,
        maxExtractedChars: 10_000,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({
      name: 'PdfExtractionError',
      code: 'CORRUPT_PDF',
      retryable: false,
    });

    const encryptedPdf = buildSyntheticPdf([['Secret text']], { encrypted: true });
    const encryptedKey = await writeStoredPdf(encryptedPdf);
    await expect(
      extractPdfFromStorage({
        storage,
        storageKey: encryptedKey,
        maxPages: 10,
        maxExtractedChars: 10_000,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({
      name: 'PdfExtractionError',
      code: 'ENCRYPTED_PDF',
      retryable: false,
    });

    await expect(
      extractPdfFromStorage({
        storage,
        storageKey: '../outside.pdf',
        maxPages: 10,
        maxExtractedChars: 10_000,
        timeoutMs: 10_000,
      }),
    ).rejects.toThrow(/Invalid storage key|escapes storage root/i);

    await expect(
      extractPdfFromStorage({
        storage,
        storageKey: `${randomUUID()}/${randomUUID()}/missing.pdf`,
        maxPages: 10,
        maxExtractedChars: 10_000,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({
      code: 'MISSING_SOURCE_FILE',
      retryable: false,
    });
  });

  it('enforces page, extracted-character, execution-time, and max-chunk limits', async () => {
    const threePagePdf = buildSyntheticPdf([
      ['Alpha paragraph on page one with enough text.'],
      ['Beta paragraph on page two with enough text.'],
      ['Gamma paragraph on page three with enough text.'],
    ]);
    const storageKey = await writeStoredPdf(threePagePdf);

    // Page limit
    await expect(
      extractPdfFromStorage({
        storage,
        storageKey,
        maxPages: 2,
        maxExtractedChars: 10_000,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: 'PAGE_LIMIT_EXCEEDED', retryable: false });

    // Character limit
    await expect(
      extractPdfFromStorage({
        storage,
        storageKey,
        maxPages: 10,
        maxExtractedChars: 50,
        timeoutMs: 10_000,
      }),
    ).rejects.toMatchObject({ code: 'CHAR_LIMIT_EXCEEDED', retryable: false });

    // Timeout limit + resource cleanup on timeout
    const slowPdfBytes = await storage.readStorageKeyBytes!(storageKey);
    expect(slowPdfBytes.length).toBeGreaterThan(0);
    const slowDestroy = vi.fn().mockResolvedValue(undefined);
    const slowGetDocument: PdfJsGetDocumentFn = () => ({
      promise: new Promise<PdfJsDocumentLike>(() => undefined),
      destroy: slowDestroy,
    });
    await expect(
      extractPdfFromStorage({
        storage,
        storageKey,
        maxPages: 10,
        maxExtractedChars: 10_000,
        timeoutMs: 15,
        getDocumentFn: slowGetDocument,
      }),
    ).rejects.toMatchObject({ code: 'EXTRACTION_TIMEOUT', retryable: false });
    expect(slowDestroy).toHaveBeenCalledTimes(1);

    // Chunk limit
    const longText = Array.from({ length: 80 }, (_, i) => `Long repeated clause number ${i + 1} for chunk limit testing.`).join(' ');
    expect(() =>
      chunkExtractedPages(
        [{ pageNumber: 1, text: longText, hasTable: false, charCount: longText.length }],
        { maxChunks: 2 },
      ),
    ).toThrowError(PdfExtractionError);
    try {
      chunkExtractedPages(
        [{ pageNumber: 1, text: longText, hasTable: false, charCount: longText.length }],
        { maxChunks: 2 },
      );
    } catch (err) {
      expect(err).toMatchObject({ code: 'CHUNK_LIMIT_EXCEEDED', retryable: false });
    }
  });

  it('cleans up PDF.js page, document, and loadingTask resources in finally blocks when extraction errors occur', async () => {
    const pdfKey = await writeStoredPdf(buildSyntheticPdf([['Valid header']]));

    const pageCleanup = vi.fn().mockReturnValue(true);
    const docCleanup = vi.fn().mockResolvedValue(undefined);
    const taskDestroy = vi.fn().mockResolvedValue(undefined);

    const mockPage1: PdfJsPageLike = {
      getTextContent: vi.fn().mockResolvedValue({ items: [{ str: 'Page one ok', transform: [1, 0, 0, 1, 72, 740], width: 60, hasEOL: true }] }),
      cleanup: pageCleanup,
    };
    const mockPage2: PdfJsPageLike = {
      getTextContent: vi.fn().mockRejectedValue(Object.assign(new Error('Stream corrupted mid-page'), { name: 'FormatError' })),
      cleanup: pageCleanup,
    };

    const mockDoc: PdfJsDocumentLike = {
      numPages: 2,
      getPage: vi.fn().mockImplementation(async (n: number) => (n === 1 ? mockPage1 : mockPage2)),
      cleanup: docCleanup,
    };
    const mockTask: PdfJsLoadingTaskLike = {
      promise: Promise.resolve(mockDoc),
      destroy: taskDestroy,
    };

    await expect(
      extractPdfFromStorage({
        storage,
        storageKey: pdfKey,
        maxPages: 10,
        maxExtractedChars: 10_000,
        timeoutMs: 5_000,
        getDocumentFn: () => mockTask,
      }),
    ).rejects.toMatchObject({ code: 'CORRUPT_PDF' });

    expect(pageCleanup).toHaveBeenCalledTimes(2);
    expect(docCleanup).toHaveBeenCalledTimes(1);
    expect(taskDestroy).toHaveBeenCalledTimes(1);
  });
});
