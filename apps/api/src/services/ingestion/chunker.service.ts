import { PdfExtractionError, type ExtractedPage } from './pdf-extractor.service.js';

export const DEFAULT_CHUNK_TARGET_CHARS = 1400;
export const DEFAULT_CHUNK_MAX_CHARS = 2000;
export const DEFAULT_CHUNK_OVERLAP_CHARS = 200;

export interface ChunkerOptions {
  targetChars?: number;
  maxChars?: number;
  overlapChars?: number;
  maxChunks: number;
}

export interface ChunkMetadata {
  hasTable: boolean;
  charLength: number;
  sourcePages: number[];
}

export interface DocumentChunkDraft {
  chunkIndex: number;
  content: string;
  pageStart: number;
  pageEnd: number;
  metadata: ChunkMetadata;
}

interface AtomicUnit {
  text: string;
  pageStart: number;
  pageEnd: number;
  isTable: boolean;
  isOverlap?: boolean;
}

function isMarkdownTableLine(line: string): boolean {
  return line.startsWith('| ') && line.endsWith(' |');
}

function hardSliceByLength(text: string, maxChars: number): string[] {
  const slices: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    let end = Math.min(cursor + maxChars, text.length);
    if (end < text.length) {
      const lastSpace = text.lastIndexOf(' ', end);
      if (lastSpace > cursor + Math.floor(maxChars * 0.4)) {
        end = lastSpace;
      }
    }
    const piece = text.slice(cursor, end).trim();
    if (piece.length > 0) {
      slices.push(piece);
    }
    cursor = end;
    while (cursor < text.length && /\s/.test(text[cursor]!)) {
      cursor += 1;
    }
  }
  return slices;
}

function splitLongParagraph(paragraph: string, maxChars: number): string[] {
  const trimmed = paragraph.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];

  const sentences = trimmed.split(/(?<=[.!?])\s+/).filter((s) => s.length > 0);
  if (sentences.length <= 1) {
    return hardSliceByLength(trimmed, maxChars);
  }

  const out: string[] = [];
  let current = '';

  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      if (current) {
        out.push(current);
        current = '';
      }
      out.push(...hardSliceByLength(sentence, maxChars));
      continue;
    }

    const candidate = current ? `${current} ${sentence}` : sentence;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      if (current) {
        out.push(current);
      }
      current = sentence;
    }
  }

  if (current) {
    out.push(current);
  }
  return out;
}

function splitLargeTableBlock(rows: string[], maxChars: number): string[] {
  const full = rows.join('\n');
  if (full.length <= maxChars) {
    return [full];
  }

  const headerRow = rows[0]!;
  const chunks: string[] = [];
  let currentRows: string[] = [];

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (row.length > maxChars) {
      if (currentRows.length > 0) {
        chunks.push(currentRows.join('\n'));
        currentRows = [];
      }
      chunks.push(...hardSliceByLength(row, maxChars));
      continue;
    }

    const candidate = [...currentRows, row].join('\n');
    if (candidate.length <= maxChars) {
      currentRows.push(row);
    } else {
      if (currentRows.length > 0) {
        chunks.push(currentRows.join('\n'));
      }
      if (i > 0 && headerRow.length + 1 + row.length <= maxChars) {
        currentRows = [headerRow, row];
      } else {
        currentRows = [row];
      }
    }
  }

  if (currentRows.length > 0) {
    chunks.push(currentRows.join('\n'));
  }

  return chunks;
}

function splitPageIntoUnits(page: ExtractedPage, maxChars: number): AtomicUnit[] {
  if (!page.text.trim()) {
    return [];
  }

  const units: AtomicUnit[] = [];
  const rawLines = page.text.split('\n');
  let paragraphLines: string[] = [];
  let tableLines: string[] = [];

  const flushParagraph = () => {
    if (paragraphLines.length === 0) return;
    const text = paragraphLines.join('\n').trim();
    paragraphLines = [];
    for (const part of splitLongParagraph(text, maxChars)) {
      units.push({
        text: part,
        pageStart: page.pageNumber,
        pageEnd: page.pageNumber,
        isTable: false,
      });
    }
  };

  const flushTable = () => {
    if (tableLines.length === 0) return;
    const rows = [...tableLines];
    tableLines = [];
    for (const part of splitLargeTableBlock(rows, maxChars)) {
      units.push({
        text: part,
        pageStart: page.pageNumber,
        pageEnd: page.pageNumber,
        isTable: true,
      });
    }
  };

  for (const line of rawLines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      flushTable();
      flushParagraph();
      continue;
    }

    if (isMarkdownTableLine(trimmed)) {
      flushParagraph();
      tableLines.push(trimmed);
    } else {
      flushTable();
      paragraphLines.push(trimmed);
    }
  }

  flushTable();
  flushParagraph();

  return units;
}

function extractOverlapTail(
  units: ReadonlyArray<AtomicUnit>,
  overlapChars: number,
): { text: string; pageStart: number; pageEnd: number } | null {
  if (overlapChars <= 0 || units.length === 0) {
    return null;
  }

  const primaryUnits = units.filter((u) => !u.isOverlap);
  const sourceUnits = primaryUnits.length > 0 ? primaryUnits : units;
  const lastUnit = sourceUnits[sourceUnits.length - 1]!;
  if (lastUnit.isTable) {
    return null;
  }

  const collected: AtomicUnit[] = [];
  let collectedLen = 0;

  for (let i = sourceUnits.length - 1; i >= 0; i -= 1) {
    const unit = sourceUnits[i]!;
    if (unit.isTable) {
      break;
    }
    collected.unshift(unit);
    collectedLen += unit.text.length + (collected.length > 1 ? 2 : 0);
    if (collectedLen >= overlapChars) {
      break;
    }
  }

  if (collected.length === 0) {
    return null;
  }

  const combined = collected.map((u) => u.text).join('\n\n').trim();
  if (!combined) {
    return null;
  }

  let tail = combined.length <= overlapChars ? combined : combined.slice(-overlapChars);
  if (combined.length > overlapChars) {
    const firstSpace = tail.search(/\s/);
    if (firstSpace > 0 && firstSpace < tail.length - 1) {
      tail = tail.slice(firstSpace + 1);
    }
  }

  const cleanedTail = tail.trim();
  if (!cleanedTail) {
    return null;
  }

  // Determine which collected units actually contributed characters to cleanedTail.
  let remaining = cleanedTail.length;
  let pageStart = collected[collected.length - 1]!.pageStart;
  const pageEnd = collected[collected.length - 1]!.pageEnd;
  for (let i = collected.length - 1; i >= 0; i -= 1) {
    const u = collected[i]!;
    pageStart = Math.min(pageStart, u.pageStart);
    remaining -= u.text.length + 2;
    if (remaining <= 0) {
      break;
    }
  }

  return {
    text: cleanedTail,
    pageStart,
    pageEnd,
  };
}

/**
 * Splits extracted pages into ordered, page-aware chunks targeting ~1400 chars (hard limit ~2000)
 * with ~200-char narrative overlap while keeping reasonable table blocks intact.
 */
export function chunkExtractedPages(
  pages: ReadonlyArray<ExtractedPage>,
  options: ChunkerOptions,
): DocumentChunkDraft[] {
  const targetChars = options.targetChars ?? DEFAULT_CHUNK_TARGET_CHARS;
  const maxChars = options.maxChars ?? DEFAULT_CHUNK_MAX_CHARS;
  const overlapChars = options.overlapChars ?? DEFAULT_CHUNK_OVERLAP_CHARS;
  const maxChunks = options.maxChunks;

  if (
    targetChars <= 0 ||
    maxChars < targetChars ||
    overlapChars < 0 ||
    overlapChars >= targetChars ||
    maxChunks <= 0
  ) {
    throw new Error('Invalid chunker bounds configuration.');
  }

  const units: AtomicUnit[] = [];
  for (const page of pages) {
    units.push(...splitPageIntoUnits(page, maxChars));
  }

  if (units.length === 0) {
    throw new PdfExtractionError(
      'EMPTY_OR_SCANNED_PDF',
      'No extractable text units remained after PDF extraction.',
      false,
    );
  }

  const chunks: DocumentChunkDraft[] = [];
  let activeUnits: AtomicUnit[] = [];
  let activeLength = 0;

  const pushChunk = (flushedUnits: AtomicUnit[]) => {
    const content = flushedUnits.map((u) => u.text).join('\n\n').trim();
    if (!content) return;

    const pageSet = new Set<number>();
    for (const u of flushedUnits) {
      for (let p = u.pageStart; p <= u.pageEnd; p += 1) {
        pageSet.add(p);
      }
    }
    const sourcePages = Array.from(pageSet).sort((a, b) => a - b);
    const pageStart = sourcePages[0]!;
    const pageEnd = sourcePages[sourcePages.length - 1]!;
    const hasTable = flushedUnits.some((u) => u.isTable);

    const draft: DocumentChunkDraft = {
      chunkIndex: chunks.length,
      content,
      pageStart,
      pageEnd,
      metadata: {
        hasTable,
        charLength: content.length,
        sourcePages,
      },
    };

    if (chunks.length + 1 > maxChunks) {
      throw new PdfExtractionError(
        'CHUNK_LIMIT_EXCEEDED',
        `Document generated more than the allowed limit of ${maxChunks} chunks.`,
        false,
      );
    }

    chunks.push(draft);
  };

  for (const unit of units) {
    const separatorLen = activeUnits.length > 0 ? 2 : 0;
    const candidateLen = activeLength + separatorLen + unit.text.length;

    const shouldFlush =
      activeUnits.length > 0 &&
      (candidateLen > maxChars || activeLength >= targetChars);

    if (shouldFlush) {
      const flushed = activeUnits;
      pushChunk(flushed);

      const overlap = unit.isTable ? null : extractOverlapTail(flushed, overlapChars);
      if (overlap && overlap.text.length + 2 + unit.text.length <= maxChars) {
        activeUnits = [
          {
            text: overlap.text,
            pageStart: overlap.pageStart,
            pageEnd: overlap.pageEnd,
            isTable: false,
            isOverlap: true,
          },
          unit,
        ];
        activeLength = overlap.text.length + 2 + unit.text.length;
      } else {
        activeUnits = [unit];
        activeLength = unit.text.length;
      }
      continue;
    }

    activeUnits.push(unit);
    activeLength = candidateLen;
  }

  if (activeUnits.length > 0) {
    pushChunk(activeUnits);
  }

  return chunks;
}
