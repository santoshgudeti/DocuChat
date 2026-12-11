export interface SecurityHeaderEntry {
  key: string;
  value: string;
}

export interface BuildSecurityHeadersOptions {
  isProduction: boolean;
}

const BASE_SECURITY_HEADERS: readonly SecurityHeaderEntry[] = [
  {
    key: 'X-Content-Type-Options',
    value: 'nosniff',
  },
  {
    key: 'X-Frame-Options',
    value: 'DENY',
  },
  {
    key: 'Referrer-Policy',
    value: 'strict-origin-when-cross-origin',
  },
  {
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(), geolocation=()',
  },
];

const HSTS_HEADER: SecurityHeaderEntry = {
  key: 'Strict-Transport-Security',
  value: 'max-age=31536000; includeSubDomains',
};

/**
 * Builds browser security response headers for the Next.js web application.
 *
 * CSP is intentionally omitted from static headers because Next.js App Router
 * emits inline RSC hydration scripts (`self.__next_f.push(...)`) that would
 * require per-request nonce middleware and dynamic rendering across routes.
 */
export function buildSecurityHeaders({
  isProduction,
}: BuildSecurityHeadersOptions): SecurityHeaderEntry[] {
  return isProduction ? [...BASE_SECURITY_HEADERS, HSTS_HEADER] : [...BASE_SECURITY_HEADERS];
}
