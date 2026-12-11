// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSecurityHeaders } from '@/lib/security-headers';
import nextConfig from '@/next.config';

describe('Phase 5.4 M4: Next.js security headers', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('disables X-Powered-By and configures baseline security headers on /:path* without HSTS in non-production', async () => {
    vi.stubEnv('NODE_ENV', 'development');

    expect(nextConfig.poweredByHeader).toBe(false);
    expect(typeof nextConfig.headers).toBe('function');

    const rules = await nextConfig.headers!();
    expect(rules).toHaveLength(1);
    expect(rules[0]?.source).toBe('/:path*');

    const headerMap = new Map(rules[0]?.headers.map((entry) => [entry.key, entry.value]));
    expect(headerMap.get('X-Content-Type-Options')).toBe('nosniff');
    expect(headerMap.get('X-Frame-Options')).toBe('DENY');
    expect(headerMap.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    expect(headerMap.get('Permissions-Policy')).toBe('camera=(), microphone=(), geolocation=()');
    expect(headerMap.has('Strict-Transport-Security')).toBe(false);
    expect(headerMap.has('Content-Security-Policy')).toBe(false);
  });

  it('includes Strict-Transport-Security only in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');

    const rules = await nextConfig.headers!();
    const headerMap = new Map(rules[0]?.headers.map((entry) => [entry.key, entry.value]));

    expect(headerMap.get('X-Content-Type-Options')).toBe('nosniff');
    expect(headerMap.get('X-Frame-Options')).toBe('DENY');
    expect(headerMap.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    expect(headerMap.get('Permissions-Policy')).toBe('camera=(), microphone=(), geolocation=()');
    expect(headerMap.get('Strict-Transport-Security')).toBe('max-age=31536000; includeSubDomains');
  });

  it('returns consistent header objects from buildSecurityHeaders', () => {
    const devHeaders = buildSecurityHeaders({ isProduction: false });
    const prodHeaders = buildSecurityHeaders({ isProduction: true });

    expect(devHeaders).toHaveLength(4);
    expect(prodHeaders).toHaveLength(5);
    expect(prodHeaders.at(-1)).toEqual({
      key: 'Strict-Transport-Security',
      value: 'max-age=31536000; includeSubDomains',
    });
  });
});
