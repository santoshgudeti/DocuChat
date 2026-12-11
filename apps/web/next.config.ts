import type { NextConfig } from 'next';
import { DEFAULT_PROXY_TIMEOUT_MS, resolveApiProxyTarget } from './lib/proxy-config';
import { buildSecurityHeaders } from './lib/security-headers';

const nextConfig: NextConfig = {
  poweredByHeader: false,
  experimental: {
    proxyTimeout: DEFAULT_PROXY_TIMEOUT_MS,
  },
  async headers() {
    const securityHeaders = buildSecurityHeaders({
      isProduction: process.env.NODE_ENV === 'production',
    });

    return [
      {
        source: '/:path*',
        headers: securityHeaders,
      },
    ];
  },
  async rewrites() {
    const apiProxyTarget = resolveApiProxyTarget(process.env);

    return [
      {
        source: '/api/:path*',
        destination: `${apiProxyTarget}/:path*`,
      },
    ];
  },
};

export default nextConfig;
