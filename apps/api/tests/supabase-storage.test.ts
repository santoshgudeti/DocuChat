import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseEnv, resolveSupabaseStorageConfig } from '../src/config/env.js';
import { createConfiguredStorageBackend } from '../src/services/storage/storage-factory.js';
import { createSupabaseStorageBackend } from '../src/services/storage/supabase-storage.service.js';

function makeBaseProdEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://prod_user:strong_db_pass@db.internal:5432/docuchat?sslmode=require',
    GEMINI_API_KEY: 'test-nonempty-server-key-for-env-validation',
    SESSION_TOKEN_SECRET: randomBytes(32).toString('hex'),
    WEB_ORIGIN: 'https://docuchat.example.com',
    STORAGE_ROOT: '/tmp/docuchat-storage',
    TRUST_PROXY: '1',
  };

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Supabase Storage configuration & backend', () => {
  it('validates optional and all-or-nothing Supabase env variables safely', () => {
    const localOnly = parseEnv(makeBaseProdEnv());
    expect(resolveSupabaseStorageConfig(localOnly)).toBeNull();
    expect(createConfiguredStorageBackend(localOnly).provider).toBe('local');

    // Partial configuration must fail fast rather than silently falling back to /tmp
    expect(() =>
      parseEnv(makeBaseProdEnv({ SUPABASE_URL: 'https://proj.supabase.co' })),
    ).toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
    expect(() =>
      parseEnv(makeBaseProdEnv({ SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test_value' })),
    ).toThrow(/SUPABASE_URL/);
    expect(() =>
      parseEnv(makeBaseProdEnv({ SUPABASE_STORAGE_BUCKET: 'docuchat-pdfs' })),
    ).toThrow(/SUPABASE_URL/);

    // Production requires HTTPS for non-loopback Supabase URL
    expect(() =>
      parseEnv(
        makeBaseProdEnv({
          SUPABASE_URL: 'http://proj.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test_value',
        }),
      ),
    ).toThrow(/https:\/\//);

    // Valid full configuration activates Supabase backend with default or explicit bucket
    const configured = parseEnv(
      makeBaseProdEnv({
        SUPABASE_URL: 'https://proj.supabase.co/',
        SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test_value',
        SUPABASE_STORAGE_BUCKET: 'docuchat-pdfs',
      }),
    );
    expect(resolveSupabaseStorageConfig(configured)).toEqual({
      url: 'https://proj.supabase.co',
      serviceRoleKey: 'sb_secret_test_value',
      bucket: 'docuchat-pdfs',
      timeoutMs: 30_000,
    });

    const selection = createConfiguredStorageBackend(configured);
    expect(selection.provider).toBe('supabase');
    expect(selection.bucket).toBe('docuchat-pdfs');
  });

  it('uses apikey-only header for sb_secret_* keys and Bearer auth for legacy JWT keys', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(Buffer.from('%PDF-1.4\nhello'), {
        status: 200,
        headers: { 'content-type': 'application/pdf' },
      });
    });

    const modernBackend = createSupabaseStorageBackend({
      url: 'https://proj.supabase.co',
      serviceRoleKey: 'sb_secret_modern_key',
      bucket: 'docuchat-pdfs',
      fetchImpl: mockFetch,
    });
    await modernBackend.readStorageKeyBytes!('user-1/doc-1/ver-1.pdf');

    const modernHeaders = calls[0]!.init?.headers as Record<string, string>;
    expect(modernHeaders.apikey).toBe('sb_secret_modern_key');
    expect(modernHeaders.Authorization).toBeUndefined();
    expect(calls[0]!.url).toBe(
      'https://proj.supabase.co/storage/v1/object/docuchat-pdfs/user-1/doc-1/ver-1.pdf',
    );

    const legacyBackend = createSupabaseStorageBackend({
      url: 'https://proj.supabase.co',
      serviceRoleKey: 'eyJlegacy.jwt.token',
      bucket: 'docuchat-pdfs',
      fetchImpl: mockFetch,
    });
    await legacyBackend.readStorageKeyBytes!('user-1/doc-1/ver-1.pdf');

    const legacyHeaders = calls[1]!.init?.headers as Record<string, string>;
    expect(legacyHeaders.apikey).toBe('eyJlegacy.jwt.token');
    expect(legacyHeaders.Authorization).toBe('Bearer eyJlegacy.jwt.token');
  });

  it('stores staged PDFs, removes staged file, validates downloaded PDFs, and handles ENOENT/404 idempotently', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'docuchat-supa-'));
    tempDirs.push(tmpDir);
    const stagedPath = path.join(tmpDir, 'upload.part');
    const pdfPayload = Buffer.from('%PDF-1.4\n%Test object\n');
    await fs.writeFile(stagedPath, pdfPayload);

    const store = new Map<string, Uint8Array>();

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();

      if (method === 'POST') {
        const body = init?.body as Uint8Array;
        store.set(url, new Uint8Array(body));
        return new Response(JSON.stringify({ Key: 'docuchat-pdfs/u/d/v.pdf' }), { status: 200 });
      }
      if (method === 'GET') {
        const found = store.get(url);
        if (!found) {
          return new Response(
            JSON.stringify({ statusCode: '404', error: 'not_found', message: 'Object not found' }),
            { status: 400 },
          );
        }
        return new Response(found, {
          status: 200,
          headers: { 'content-length': String(found.byteLength) },
        });
      }
      if (method === 'DELETE') {
        const existed = store.delete(url);
        if (!existed) {
          return new Response(JSON.stringify({ message: 'Object not found' }), { status: 404 });
        }
        return new Response(JSON.stringify({ message: 'Successfully deleted' }), { status: 200 });
      }
      return new Response('Method Not Allowed', { status: 405 });
    });

    const backend = createSupabaseStorageBackend({
      url: 'https://proj.supabase.co',
      serviceRoleKey: 'sb_secret_test_key',
      bucket: 'docuchat-pdfs',
      fetchImpl: mockFetch,
    });

    const key = 'user-1/doc-1/ver-1.pdf';
    await backend.storeStagedFile!(stagedPath, key);

    // Staged temp file must be cleaned up after remote upload succeeds
    await expect(fs.access(stagedPath)).rejects.toThrow();

    // Download returns exact bytes and respects maxBytes bounds
    const bytes = await backend.readStorageKeyBytes!(key, 1024);
    expect(Buffer.from(bytes).equals(pdfPayload)).toBe(true);
    await expect(backend.readStorageKeyBytes!(key, 4)).rejects.toThrow(/exceeds the maximum/);

    // Delete works and second delete is idempotent
    expect(await backend.unlinkStorageKey(key)).toEqual({ removed: true, wasMissing: false });
    expect(await backend.unlinkStorageKey(key)).toEqual({ removed: true, wasMissing: true });

    // Missing object read raises ENOENT so worker emits MISSING_SOURCE_FILE and route returns 404
    await expect(backend.readStorageKeyBytes!(key)).rejects.toMatchObject({ code: 'ENOENT' });

    // Traversal keys are rejected before any HTTP call
    await expect(backend.readStorageKeyBytes!('../escape.pdf')).rejects.toMatchObject({
      code: 'INVALID_STORAGE_PATH',
    });
    await expect(backend.unlinkStorageKey('/abs/path.pdf')).rejects.toMatchObject({
      code: 'INVALID_STORAGE_PATH',
    });
  });

  it('rejects non-PDF downloads and propagates delete failures for retry without leaking secrets', async () => {
    const secret = 'sb_secret_do_not_leak_this_key';
    const mockFetch: typeof fetch = vi.fn(async (_input, init) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET') {
        return new Response('not-a-pdf-body', { status: 200 });
      }
      return new Response('Upstream error', { status: 500 });
    });

    const backend = createSupabaseStorageBackend({
      url: 'https://proj.supabase.co',
      serviceRoleKey: secret,
      bucket: 'docuchat-pdfs',
      fetchImpl: mockFetch,
    });

    await expect(backend.readStorageKeyBytes!('u/d/v.pdf')).rejects.toMatchObject({
      code: 'INVALID_FILE_TYPE',
    });

    let caughtMessage = '';
    try {
      await backend.unlinkStorageKey('u/d/v.pdf');
    } catch (err) {
      caughtMessage = err instanceof Error ? err.message : String(err);
    }
    expect(caughtMessage).toContain('HTTP 500');
    expect(caughtMessage).not.toContain(secret);
  });
});
