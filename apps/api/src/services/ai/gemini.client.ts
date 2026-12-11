import '../../config/load-env.js';
import { GoogleGenAI } from '@google/genai';

/**
 * Create the Gemini SDK client lazily so the API can boot before a developer
 * has configured a key. AI routes must call this only after configuration
 * has been checked; the key is never sent to the browser.
 */
export function getGeminiClient(apiKey = process.env.GEMINI_API_KEY): GoogleGenAI {
  const trimmed = apiKey?.trim();

  if (!trimmed) {
    throw new Error('GEMINI_API_KEY is not configured. Add it to the server .env file.');
  }

  return new GoogleGenAI({ apiKey: trimmed });
}

export const geminiModels = {
  generation: process.env.GEMINI_GENERATION_MODEL ?? 'gemini-3.5-flash-lite',
  embedding: process.env.GEMINI_EMBEDDING_MODEL ?? 'gemini-embedding-001',
  embeddingDimensions: Number(process.env.GEMINI_EMBEDDING_DIMENSIONS ?? 768),
} as const;
