import { sanitizeErrorForLog } from '../../utils/errors.js';
import { geminiModels, getGeminiClient } from '../ai/gemini.client.js';
import { categorizeGenAiError, runWithAbortAndTimeout } from '../ai/gemini-errors.js';

export const DEFAULT_EMBEDDING_TASK_TYPE = 'RETRIEVAL_DOCUMENT';
export const QUERY_EMBEDDING_TASK_TYPE = 'RETRIEVAL_QUERY';
export const DEFAULT_EMBEDDING_BATCH_SIZE = 50;
export const MAX_EMBEDDING_BATCH_SIZE = 100;
export const DEFAULT_EMBEDDING_TIMEOUT_MS = 30_000;

export type EmbeddingErrorCode =
  | 'EMBEDDING_MISSING_API_KEY'
  | 'EMBEDDING_AUTH_FAILED'
  | 'EMBEDDING_INVALID_CONFIG'
  | 'EMBEDDING_INVALID_RESPONSE'
  | 'EMBEDDING_ZERO_NORM'
  | 'EMBEDDING_RATE_LIMITED'
  | 'EMBEDDING_TRANSIENT_FAILURE'
  | 'EMBEDDING_TIMEOUT'
  | 'EMBEDDING_ABORTED';

export class EmbeddingError extends Error {
  readonly code: EmbeddingErrorCode;
  readonly retryable: boolean;

  constructor(code: EmbeddingErrorCode, message: string, retryable: boolean) {
    super(message);
    this.name = 'EmbeddingError';
    this.code = code;
    this.retryable = retryable;
  }
}

export interface EmbedDocumentsOptions {
  signal?: AbortSignal;
}

export interface EmbeddingProvider {
  readonly model: string;
  readonly dimensions: number;
  embedDocuments(texts: ReadonlyArray<string>, options?: EmbedDocumentsOptions): Promise<number[][]>;
  embedQuery?(queryText: string, options?: EmbedDocumentsOptions): Promise<number[]>;
}

export interface QueryEmbeddingProvider extends EmbeddingProvider {
  embedQuery(queryText: string, options?: EmbedDocumentsOptions): Promise<number[]>;
}

export interface GeminiModelsApiLike {
  embedContent(params: {
    model: string;
    contents: string[];
    config?: {
      taskType?: string;
      outputDimensionality?: number;
      abortSignal?: AbortSignal;
      httpOptions?: { timeout?: number };
    };
  }): Promise<{
    embeddings?: Array<{ values?: number[] }>;
  }>;
}

export interface GeminiClientLike {
  models: GeminiModelsApiLike;
}

export interface GeminiEmbeddingProviderOptions {
  apiKey?: string;
  model?: string;
  dimensions?: number;
  batchSize?: number;
  requestTimeoutMs?: number;
  clientFactory?: () => GeminiClientLike;
}

/**
 * Validates exact vector dimensionality, finite numeric coordinates, and non-zero L2 norm,
 * then returns a unit-normalized vector compatible with pgvector cosine similarity search.
 */
export function validateAndNormalizeVector(
  rawValues: unknown,
  expectedDimensions: number,
): number[] {
  if (!Array.isArray(rawValues) || rawValues.length !== expectedDimensions) {
    const actualLen = Array.isArray(rawValues) ? rawValues.length : 'non-array';
    throw new EmbeddingError(
      'EMBEDDING_INVALID_RESPONSE',
      `Expected ${expectedDimensions}-dimensional embedding vector, received ${actualLen}.`,
      false,
    );
  }

  let sumSquares = 0;
  for (let i = 0; i < rawValues.length; i += 1) {
    const val = rawValues[i];
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      throw new EmbeddingError(
        'EMBEDDING_INVALID_RESPONSE',
        'Embedding vector contains non-finite numeric values.',
        false,
      );
    }
    sumSquares += val * val;
  }

  const norm = Math.sqrt(sumSquares);
  if (!Number.isFinite(norm) || norm <= 1e-12) {
    throw new EmbeddingError(
      'EMBEDDING_ZERO_NORM',
      'Embedding vector has zero norm and cannot be normalized.',
      false,
    );
  }

  const normalized = new Array<number>(rawValues.length);
  for (let i = 0; i < rawValues.length; i += 1) {
    normalized[i] = rawValues[i]! / norm;
  }
  return normalized;
}

export function classifyEmbeddingError(
  err: unknown,
  options: { timedOut?: boolean; aborted?: boolean } = {},
): EmbeddingError {
  if (err instanceof EmbeddingError) {
    return err;
  }

  const meta = err as { _genAiTimedOut?: boolean; _genAiAborted?: boolean } | null;
  const timedOut = options.timedOut ?? meta?._genAiTimedOut ?? false;
  const aborted = options.aborted ?? meta?._genAiAborted ?? false;

  switch (categorizeGenAiError(err, { timedOut, aborted })) {
    case 'ABORTED':
      return new EmbeddingError('EMBEDDING_ABORTED', 'Embedding request was aborted.', false);
    case 'TIMEOUT':
      return new EmbeddingError('EMBEDDING_TIMEOUT', 'Gemini embedding request timed out.', true);
    case 'MISSING_API_KEY':
      return new EmbeddingError(
        'EMBEDDING_MISSING_API_KEY',
        'GEMINI_API_KEY is not configured on the server.',
        false,
      );
    case 'RATE_LIMITED':
      return new EmbeddingError(
        'EMBEDDING_RATE_LIMITED',
        'Gemini embedding API rate limit reached.',
        true,
      );
    case 'AUTH_FAILED':
      return new EmbeddingError(
        'EMBEDDING_AUTH_FAILED',
        'Gemini API authentication or authorization failed.',
        false,
      );
    case 'INVALID_CONFIG':
      return new EmbeddingError(
        'EMBEDDING_INVALID_CONFIG',
        `Invalid Gemini embedding configuration: ${sanitizeErrorForLog(err)}`,
        false,
      );
    case 'TRANSIENT_FAILURE':
      return new EmbeddingError(
        'EMBEDDING_TRANSIENT_FAILURE',
        'Temporary Gemini API or network failure during embedding generation.',
        true,
      );
    default:
      return new EmbeddingError(
        'EMBEDDING_INVALID_RESPONSE',
        `Gemini embedding failed: ${sanitizeErrorForLog(err)}`,
        false,
      );
  }
}

/**
 * Generates normalized document chunk embeddings via @google/genai (gemini-embedding-001, 768-d, RETRIEVAL_DOCUMENT).
 */
export class GeminiEmbeddingProvider implements QueryEmbeddingProvider {
  readonly model: string;
  readonly dimensions: number;
  readonly batchSize: number;
  readonly requestTimeoutMs: number;
  private readonly clientFactory: () => GeminiClientLike;

  constructor(options: GeminiEmbeddingProviderOptions = {}) {
    const model = (options.model ?? geminiModels.embedding).trim();
    const dimensions = options.dimensions ?? geminiModels.embeddingDimensions;
    const batchSize = options.batchSize ?? DEFAULT_EMBEDDING_BATCH_SIZE;
    const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_EMBEDDING_TIMEOUT_MS;

    if (!model) {
      throw new EmbeddingError('EMBEDDING_INVALID_CONFIG', 'Embedding model name is required.', false);
    }
    if (!Number.isInteger(dimensions) || dimensions <= 0 || dimensions > 3072) {
      throw new EmbeddingError(
        'EMBEDDING_INVALID_CONFIG',
        'Embedding dimensions must be a positive integer <= 3072.',
        false,
      );
    }
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_EMBEDDING_BATCH_SIZE) {
      throw new EmbeddingError(
        'EMBEDDING_INVALID_CONFIG',
        `Embedding batchSize must be an integer between 1 and ${MAX_EMBEDDING_BATCH_SIZE}.`,
        false,
      );
    }
    if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 50) {
      throw new EmbeddingError(
        'EMBEDDING_INVALID_CONFIG',
        'Embedding requestTimeoutMs must be a positive integer >= 50.',
        false,
      );
    }

    this.model = model;
    this.dimensions = dimensions;
    this.batchSize = batchSize;
    this.requestTimeoutMs = requestTimeoutMs;
    this.clientFactory = options.clientFactory ?? (() => getGeminiClient(options.apiKey));
  }

  async embedDocuments(
    texts: ReadonlyArray<string>,
    options: EmbedDocumentsOptions = {},
  ): Promise<number[][]> {
    if (options.signal?.aborted) {
      throw new EmbeddingError('EMBEDDING_ABORTED', 'Embedding request was aborted.', false);
    }

    if (texts.length === 0) {
      return [];
    }

    for (const text of texts) {
      if (typeof text !== 'string' || text.trim().length === 0) {
        throw new EmbeddingError(
          'EMBEDDING_INVALID_CONFIG',
          'Cannot generate embeddings for empty chunk content.',
          false,
        );
      }
    }

    let client: GeminiClientLike;
    try {
      client = this.clientFactory();
    } catch (err) {
      throw classifyEmbeddingError(err);
    }

    const vectors: number[][] = [];

    for (let start = 0; start < texts.length; start += this.batchSize) {
      if (options.signal?.aborted) {
        throw new EmbeddingError('EMBEDDING_ABORTED', 'Embedding request was aborted.', false);
      }

      const batch = texts.slice(start, start + this.batchSize);
      const batchVectors = await this.embedSingleBatch(
        client,
        batch,
        DEFAULT_EMBEDDING_TASK_TYPE,
        options.signal,
      );
      vectors.push(...batchVectors);
    }

    return vectors;
  }

  async embedQuery(
    queryText: string,
    options: EmbedDocumentsOptions = {},
  ): Promise<number[]> {
    if (options.signal?.aborted) {
      throw new EmbeddingError('EMBEDDING_ABORTED', 'Embedding request was aborted.', false);
    }

    if (typeof queryText !== 'string' || queryText.trim().length === 0) {
      throw new EmbeddingError(
        'EMBEDDING_INVALID_CONFIG',
        'Cannot generate query embedding for empty input.',
        false,
      );
    }

    let client: GeminiClientLike;
    try {
      client = this.clientFactory();
    } catch (err) {
      throw classifyEmbeddingError(err);
    }

    const vectors = await this.embedSingleBatch(
      client,
      [queryText.trim()],
      QUERY_EMBEDDING_TASK_TYPE,
      options.signal,
    );
    return vectors[0]!;
  }

  private async embedSingleBatch(
    client: GeminiClientLike,
    batch: string[],
    taskType: string,
    externalSignal?: AbortSignal,
  ): Promise<number[][]> {
    try {
      const { value: response } = await runWithAbortAndTimeout(
        (signal) =>
          client.models.embedContent({
            model: this.model,
            contents: batch,
            config: {
              taskType,
              outputDimensionality: this.dimensions,
              abortSignal: signal,
              httpOptions: { timeout: this.requestTimeoutMs },
            },
          }),
        this.requestTimeoutMs,
        externalSignal,
      );

      const embeddings = response?.embeddings;
      if (!Array.isArray(embeddings) || embeddings.length !== batch.length) {
        throw new EmbeddingError(
          'EMBEDDING_INVALID_RESPONSE',
          `Expected ${batch.length} embeddings from Gemini API, received ${Array.isArray(embeddings) ? embeddings.length : 'none'}.`,
          false,
        );
      }

      return embeddings.map((item) => validateAndNormalizeVector(item?.values, this.dimensions));
    } catch (err) {
      throw classifyEmbeddingError(err);
    }
  }
}
