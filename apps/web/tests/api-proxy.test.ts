// @vitest-environment node
import http from 'node:http';
import { createRequire } from 'node:module';
import url from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildApiUrl,
  DEFAULT_LOCAL_API_URL,
  DEFAULT_PROXY_TIMEOUT_MS,
  resolveApiBaseUrl,
  resolveApiProxyTarget,
} from '@/lib/proxy-config';
import nextConfig from '@/next.config';

const require = createRequire(import.meta.url);
const { proxyRequest } = require('next/dist/server/lib/router-utils/proxy-request.js') as {
  proxyRequest: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    parsedUrl: url.UrlWithParsedQuery,
    upgradeHead?: unknown,
    reqBody?: unknown,
    proxyTimeout?: number,
  ) => Promise<boolean>;
};

describe('Phase 6.2: Same-origin /api proxy and URL configuration', () => {
  const serversToClose: http.Server[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(
      serversToClose.splice(0).map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve());
          }),
      ),
    );
  });

  it('resolves relative /api and absolute base URLs cleanly', () => {
    expect(resolveApiBaseUrl(undefined)).toBe(DEFAULT_LOCAL_API_URL);
    expect(resolveApiBaseUrl('   ')).toBe(DEFAULT_LOCAL_API_URL);
    expect(resolveApiBaseUrl('/api')).toBe('/api');
    expect(resolveApiBaseUrl('/api/')).toBe('/api');
    expect(resolveApiBaseUrl('/')).toBe('');
    expect(resolveApiBaseUrl('https://api.example.com/')).toBe('https://api.example.com');

    expect(buildApiUrl('/auth/login', '/api')).toBe('/api/auth/login');
    expect(buildApiUrl('documents?scope=all', '/api')).toBe('/api/documents?scope=all');
    expect(buildApiUrl('/health', '')).toBe('/health');
  });

  it('configures Next.js /api/:path* rewrite and timeout using API_PROXY_TARGET', async () => {
    vi.stubEnv('API_PROXY_TARGET', 'https://docuchat-api.example.com/');

    expect(nextConfig.experimental?.proxyTimeout).toBe(DEFAULT_PROXY_TIMEOUT_MS);

    const rules = await nextConfig.rewrites!();
    expect(rules).toEqual([
      {
        source: '/api/:path*',
        destination: 'https://docuchat-api.example.com/:path*',
      },
    ]);

    expect(resolveApiProxyTarget({ NODE_ENV: 'test' })).toBe(DEFAULT_LOCAL_API_URL);
    expect(() => resolveApiProxyTarget({ NODE_ENV: 'test', API_PROXY_TARGET: 'not-a-url' })).toThrow(
      /Invalid API proxy target URL/,
    );
    expect(() =>
      resolveApiProxyTarget({ NODE_ENV: 'test', API_PROXY_TARGET: 'ftp://example.com' }),
    ).toThrow(/Expected http: or https:/);
  });

  it('forwards methods, query strings, cookies, Set-Cookie, CSRF headers, 12+ MiB uploads, PDF downloads, and redirects via Next proxyRequest', async () => {
    const backendServer = http.createServer((req, res) => {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (req.method === 'POST' && parsed.pathname === '/auth/login') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.setHeader(
            'Set-Cookie',
            'docuchat_session=opaque-token-value; Path=/; HttpOnly; SameSite=Lax',
          );
          res.end(
            JSON.stringify({
              origin: req.headers.origin ?? null,
              referer: req.headers.referer ?? null,
              csrf: req.headers['x-csrf-protection'] ?? null,
              body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
            }),
          );
        });
        return;
      }

      if (req.method === 'GET' && parsed.pathname === '/auth/me') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            cookie: req.headers.cookie ?? null,
            query: parsed.searchParams.get('include'),
          }),
        );
        return;
      }

      if (req.method === 'POST' && parsed.pathname === '/documents') {
        let totalBytes = 0;
        let headSnippet = '';
        req.on('data', (chunk: Buffer) => {
          if (headSnippet.length < 200) {
            headSnippet += chunk.toString('latin1');
          }
          totalBytes += chunk.length;
        });
        req.on('end', () => {
          res.statusCode = 201;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              totalBytes,
              contentType: req.headers['content-type'] ?? '',
              cookie: req.headers.cookie ?? null,
              origin: req.headers.origin ?? null,
              csrf: req.headers['x-csrf-protection'] ?? null,
              hasPdfMagic: headSnippet.includes('%PDF-1.4'),
            }),
          );
        });
        return;
      }

      if (req.method === 'GET' && parsed.pathname === '/documents/d1/versions/v1/file') {
        const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Disposition', 'attachment; filename="report.pdf"');
        res.end(pdfBytes);
        return;
      }

      if (req.method === 'DELETE' && parsed.pathname === '/documents/d1') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            deleted: true,
            method: req.method,
            mode: parsed.searchParams.get('mode'),
            csrf: req.headers['x-csrf-protection'] ?? null,
            cookie: req.headers.cookie ?? null,
          }),
        );
        return;
      }

      if (req.method === 'GET' && parsed.pathname === '/redirect-check') {
        res.statusCode = 302;
        res.setHeader('Location', '/dashboard?from=api');
        res.end();
        return;
      }

      res.statusCode = 404;
      res.end();
    });

    await new Promise<void>((resolve) => backendServer.listen(0, '127.0.0.1', resolve));
    serversToClose.push(backendServer);
    const backendPort = (backendServer.address() as { port: number }).port;

    const proxyServer = http.createServer(async (req, res) => {
      const incomingUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (!incomingUrl.pathname.startsWith('/api/')) {
        res.statusCode = 404;
        res.end('Not Found');
        return;
      }

      const strippedPath = incomingUrl.pathname.replace(/^\/api/, '') || '/';
      const parsedTarget = url.parse(
        `http://127.0.0.1:${backendPort}${strippedPath}${incomingUrl.search}`,
        true,
      );
      await proxyRequest(req, res, parsedTarget, undefined, undefined, DEFAULT_PROXY_TIMEOUT_MS);
    });

    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    serversToClose.push(proxyServer);
    const proxyPort = (proxyServer.address() as { port: number }).port;
    const proxyOrigin = `http://127.0.0.1:${proxyPort}`;

    // 1. Login forwards Origin, Referer, X-CSRF-Protection and returns Set-Cookie
    const loginRes = await fetch(`${proxyOrigin}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: proxyOrigin,
        Referer: `${proxyOrigin}/login`,
        'X-CSRF-Protection': '1',
      },
      body: JSON.stringify({ email: 'user@example.com' }),
    });
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get('set-cookie');
    expect(setCookie).toContain('docuchat_session=opaque-token-value');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(await loginRes.json()).toEqual({
      origin: proxyOrigin,
      referer: `${proxyOrigin}/login`,
      csrf: '1',
      body: { email: 'user@example.com' },
    });

    const cookieHeader = 'docuchat_session=opaque-token-value';

    // 2. Authenticated GET preserves Cookie and query string
    const meRes = await fetch(`${proxyOrigin}/api/auth/me?include=prefs`, {
      method: 'GET',
      headers: { Cookie: cookieHeader },
    });
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toEqual({
      cookie: cookieHeader,
      query: 'prefs',
    });

    // 3. Large (>12 MiB) multipart PDF upload streams cleanly without truncation
    const largePdfPayload = Buffer.concat([
      Buffer.from('%PDF-1.4\n'),
      Buffer.alloc(12 * 1024 * 1024, 0x41),
      Buffer.from('\n%%EOF\n'),
    ]);
    const formData = new FormData();
    formData.append(
      'file',
      new Blob([largePdfPayload], { type: 'application/pdf' }),
      'large-report.pdf',
    );
    const uploadRes = await fetch(`${proxyOrigin}/api/documents`, {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        Origin: proxyOrigin,
        'X-CSRF-Protection': '1',
      },
      body: formData,
    });
    expect(uploadRes.status).toBe(201);
    const uploadJson = (await uploadRes.json()) as {
      totalBytes: number;
      contentType: string;
      cookie: string;
      origin: string;
      csrf: string;
      hasPdfMagic: boolean;
    };
    expect(uploadJson.totalBytes).toBeGreaterThan(12 * 1024 * 1024);
    expect(uploadJson.contentType).toContain('multipart/form-data; boundary=');
    expect(uploadJson.cookie).toBe(cookieHeader);
    expect(uploadJson.origin).toBe(proxyOrigin);
    expect(uploadJson.csrf).toBe('1');
    expect(uploadJson.hasPdfMagic).toBe(true);

    // 4. Streaming PDF download preserves Content-Type, Content-Disposition, and binary body
    const downloadRes = await fetch(`${proxyOrigin}/api/documents/d1/versions/v1/file`, {
      method: 'GET',
      headers: { Cookie: cookieHeader },
    });
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers.get('content-type')).toBe('application/pdf');
    expect(downloadRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(downloadRes.headers.get('content-disposition')).toBe(
      'attachment; filename="report.pdf"',
    );
    const downloadedBytes = Buffer.from(await downloadRes.arrayBuffer());
    expect(downloadedBytes.toString('utf8')).toContain('%PDF-1.4');

    // 5. DELETE forwards method, query string, Cookie, and CSRF header
    const deleteRes = await fetch(`${proxyOrigin}/api/documents/d1?mode=purge`, {
      method: 'DELETE',
      headers: {
        Cookie: cookieHeader,
        Origin: proxyOrigin,
        'X-CSRF-Protection': '1',
      },
    });
    expect(deleteRes.status).toBe(200);
    expect(await deleteRes.json()).toEqual({
      deleted: true,
      method: 'DELETE',
      mode: 'purge',
      csrf: '1',
      cookie: cookieHeader,
    });

    // 6. Redirect responses pass through with Location intact
    const redirectRes = await fetch(`${proxyOrigin}/api/redirect-check`, {
      method: 'GET',
      redirect: 'manual',
    });
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get('location')).toBe('/dashboard?from=api');
  });
});
