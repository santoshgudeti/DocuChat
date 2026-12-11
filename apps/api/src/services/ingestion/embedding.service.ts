import { sanitizeErrorForLog } from '../../utils/errors.js';
import { geminiModels, getGeminiClient } from '../ai/gemini.client.js';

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

const TRANSIENT_NETWORK_CODES = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
]);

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

function readHttpStatus(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const candidate = err as { status?: unknown; statusCode?: unknown };
  if (typeof candidate.status === 'number') return candidate.status;
  if (typeof candidate.statusCode === 'number') return candidate.statusCode;
  return null;
}

function readErrorCodes(err: unknown): string[] {
  const codes: string[] = [];
  let cursor: unknown = err;
  let depth = 0;
  while (cursor && typeof cursor === 'object' && depth < 4) {
    const obj = cursor as { code?: unknown; statusText?: unknown; cause?: unknown };
    if (typeof obj.code === 'string') {
      codes.push(obj.code.toUpperCase());
    }
    cursor = obj.cause;
    depth += 1;
  }
  return codes;
}

export function classifyEmbeddingError(
  err: unknown,
  options: { timedOut?: boolean; aborted?: boolean } = {},
): EmbeddingError {
  if (err instanceof EmbeddingError) {
    return err;
  }

  if (options.aborted) {
    return new EmbeddingError('EMBEDDING_ABORTED', 'Embedding request was aborted.', false);
  }

  if (options.timedOut) {
    return new EmbeddingError('EMBEDDING_TIMEOUT', 'Gemini embedding request timed out.', true);
  }

  const rawMessage = err instanceof Error ? err.message : String(err ?? '');
  const upperMsg = rawMessage.toUpperCase();

  if (upperMsg.includes('GEMINI_API_KEY IS NOT CONFIGURED')) {
    return new EmbeddingError(
      'EMBEDDING_MISSING_API_KEY',
      'GEMINI_API_KEY is not configured on the server.',
      false,
    );
  }

  const status = readHttpStatus(err);
  if (status === 429 || upperMsg.includes('RESOURCE_EXHAUSTED') || upperMsg.includes('RATE LIMIT')) {
    return new EmbeddingError(
      'EMBEDDING_RATE_LIMITED',
      'Gemini embedding API rate limit reached.',
      true,
    );
  }

  if (
    status === 401 ||
    status === 403 ||
    upperMsg.includes('UNAUTHENTICATED') ||
    upperMsg.includes('PERMISSION_DENIED') ||
    upperMsg.includes('API_KEY_INVALID') ||
    upperMsg.includes('API KEY NOT VALID')
  ) {
    return new EmbeddingError(
      'EMBEDDING_AUTH_FAILED',
      'Gemini API authentication or authorization failed.',
      false,
    );
  }

  if (
    status === 400 ||
    status === 404 ||
    upperMsg.includes('INVALID_ARGUMENT') ||
    upperMsg.includes('NOT_FOUND')
  ) {
    return new EmbeddingError(
      'EMBEDDING_INVALID_CONFIG',
      `Invalid Gemini embedding configuration: ${sanitizeErrorForLog(err)}`,
      false,
    );
  }

  if (
    (status !== null && status >= 500 && status <= 599) ||
    upperMsg.includes('UNAVAILABLE') ||
    upperMsg.includes('DEADLINE_EXCEEDED') ||
    upperMsg.includes('INTERNAL')
  ) {
    return new EmbeddingError(
      'EMBEDDING_TRANSIENT_FAILURE',
      'Temporary Gemini API server failure during embedding generation.',
      true,
    );
  }

  const errorCodes = readErrorCodes(err);
  if (
    errorCodes.some((code) => TRANSIENT_NETWORK_CODES.has(code)) ||
    upperMsg.includes('FETCH FAILED') ||
    upperMsg.includes('NETWORK') ||
    upperMsg.includes('SOCKET HANG UP')
  ) {
    return new EmbeddingError(
      'EMBEDDING_TRANSIENT_FAILURE',
      'Temporary network failure communicating with Gemini API.',
      true,
    );
  }

  return new EmbeddingError(
    'EMBEDDING_INVALID_RESPONSE',
    `Gemini embedding failed: ${sanitizeErrorForLog(err)}`,
    false,
  );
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
    const batchController = new AbortController();
    let timedOut = false;

    const onExternalAbort = () => batchController.abort();
    if (externalSignal) {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      batchController.abort();
    }, this.requestTimeoutMs);
    timeoutHandle.unref?.();

    try {
      const apiPromise = client.models.embedContent({
        model: this.model,
        contents: batch,
        config: {
          taskType,
          outputDimensionality: this.dimensions,
          abortSignal: batchController.signal,
          httpOptions: { timeout: this.requestTimeoutMs },
        },
      });

      const response = await new Promise<Awaited<typeof apiPromise>>((resolve, reject) => {
        if (batchController.signal.aborted) {
          reject(new Error('Aborted'));
          return;
        }
        const onAbort = () => reject(new Error('Aborted'));
        batchController.signal.addEventListener('abort', onAbort, { once: true });
        apiPromise.then(
          (val) => {
            batchController.signal.removeEventListener('abort', onAbort);
            resolve(val);
          },
          (err) => {
            batchController.signal.removeEventListener('abort', onAbort);
            reject(err);
          },
        );
      });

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
      throw classifyEmbeddingError(err, {
        timedOut,
        aborted: Boolean(externalSignal?.aborted),
      });
    } finally {
      clearTimeout(timeoutHandle);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }
}
