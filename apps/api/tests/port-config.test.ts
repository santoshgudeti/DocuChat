import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DEFAULT_API_HOST, parseEnv, resolveApiListenPort } from '../src/config/env.js';

function makeBaseEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://docuchat:docuchat_dev_only@localhost:5432/docuchat?schema=public',
    SESSION_TOKEN_SECRET: randomBytes(32).toString('hex'),
    WEB_ORIGIN: 'http://localhost:3000',
  };

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete base[key];
    } else {
      base[key] = value;
    }
  }
  return base;
}

describe('Phase 6.2: Express PORT and host binding configuration', () => {
  it('binds explicitly to 0.0.0.0 and uses API_PORT fallback when PORT is omitted or empty', () => {
    expect(DEFAULT_API_HOST).toBe('0.0.0.0');

    const defaultEnv = parseEnv(makeBaseEnv());
    expect(defaultEnv.API_PORT).toBe(4000);
    expect(defaultEnv.PORT).toBeUndefined();
    expect(resolveApiListenPort(defaultEnv)).toBe(4000);

    const customFallbackEnv = parseEnv(makeBaseEnv({ PORT: '   ', API_PORT: '4567' }));
    expect(customFallbackEnv.PORT).toBeUndefined();
    expect(resolveApiListenPort(customFallbackEnv)).toBe(4567);
  });

  it('prefers platform PORT over API_PORT when provided', () => {
    const deployedEnv = parseEnv(makeBaseEnv({ PORT: '8765', API_PORT: '4000' }));
    expect(deployedEnv.PORT).toBe(8765);
    expect(deployedEnv.API_PORT).toBe(4000);
    expect(resolveApiListenPort(deployedEnv)).toBe(8765);
  });

  it('rejects invalid PORT and API_PORT values cleanly', () => {
    for (const badPort of ['0', '-1', '65536', 'not-a-number', '4000.5']) {
      expect(() => parseEnv(makeBaseEnv({ PORT: badPort }))).toThrow(
        /Invalid environment configuration/,
      );
      expect(() => parseEnv(makeBaseEnv({ API_PORT: badPort }))).toThrow(
        /Invalid environment configuration/,
      );
    }
  });
});
