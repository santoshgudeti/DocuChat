import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(scriptDir, '../../..');
dotenv.config({ path: resolve(projectRoot, '.env') });

const require = createRequire(import.meta.url);
const prismaEntry = require.resolve('prisma/build/index.js');

const result = spawnSync(process.execPath, [prismaEntry, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: process.env,
});

process.exit(result.status ?? 1);
