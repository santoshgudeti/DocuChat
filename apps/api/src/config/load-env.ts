import dotenv from 'dotenv';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Resolve from this file so the root .env is found in both src/ and dist/ runs.
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
dotenv.config({ path: resolve(projectRoot, '.env') });
