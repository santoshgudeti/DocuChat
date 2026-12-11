import { resolveSupabaseStorageConfig, type AppEnv } from '../../config/env.js';
import { createLocalStorageBackend, type StorageBackend } from './local-storage.service.js';
import { createSupabaseStorageBackend } from './supabase-storage.service.js';

export type StorageProviderKind = 'local' | 'supabase';

export interface ConfiguredStorageSelection {
  provider: StorageProviderKind;
  bucket?: string;
  storage: StorageBackend;
}

/**
 * Selects Supabase private bucket storage when configured, otherwise falls back to local disk storage.
 */
export function createConfiguredStorageBackend(appEnv: AppEnv): ConfiguredStorageSelection {
  const supabaseConfig = resolveSupabaseStorageConfig(appEnv);
  if (supabaseConfig) {
    return {
      provider: 'supabase',
      bucket: supabaseConfig.bucket,
      storage: createSupabaseStorageBackend(supabaseConfig),
    };
  }

  return {
    provider: 'local',
    storage: createLocalStorageBackend(appEnv.STORAGE_ROOT),
  };
}
