export const DEFAULT_LOCAL_API_URL = 'http://localhost:4000';
export const DEFAULT_PROXY_TIMEOUT_MS = 120_000;

export function resolveApiBaseUrl(rawValue?: string): string {
  const trimmed = rawValue?.trim();
  if (!trimmed) {
    return DEFAULT_LOCAL_API_URL;
  }
  if (trimmed === '/') {
    return '';
  }
  return trimmed.replace(/\/+$/, '');
}

export function buildApiUrl(path: string, baseUrl: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${baseUrl}${normalizedPath}`;
}

export function resolveApiProxyTarget(rawEnv: NodeJS.ProcessEnv = process.env): string {
  const candidate =
    rawEnv.API_PROXY_TARGET?.trim() ||
    rawEnv.API_BASE_URL?.trim() ||
    DEFAULT_LOCAL_API_URL;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid API proxy target URL: "${candidate}"`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid API proxy target protocol "${parsed.protocol}". Expected http: or https:.`,
    );
  }

  return parsed.toString().replace(/\/+$/, '');
}
