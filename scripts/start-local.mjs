import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptDir, '..');
const envPath = path.join(rootDir, '.env');
const prepareOnly = process.argv.includes('--prepare-only');

function resolveSpawn(command, args) {
  if (process.platform === 'win32' && command === 'npm') {
    return { bin: 'cmd.exe', argv: ['/d', '/s', '/c', 'npm', ...args] };
  }
  return { bin: command, argv: args };
}

function parseEnvFile(content) {
  const values = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const cleanLine = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIndex = cleanLine.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = cleanLine.slice(0, eqIndex).trim();
    let value = cleanLine.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

function runSync(command, args, label) {
  const { bin, argv } = resolveSpawn(command, args);
  const result = spawnSync(bin, argv, {
    cwd: rootDir,
    stdio: 'inherit',
    env: childEnv,
  });

  if (result.error) {
    console.error(`[start:local] Failed while running ${label}: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`[start:local] ${label} exited with code ${result.status ?? 1}.`);
    process.exit(result.status ?? 1);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

if (!fs.existsSync(envPath)) {
  console.error('[start:local] Missing root .env file.');
  console.error('Copy .env.example to .env, set SESSION_TOKEN_SECRET (64 hex chars), and add GEMINI_API_KEY.');
  console.error('Example:');
  console.error('  cp .env.example .env');
  console.error(
    '  node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"',
  );
  process.exit(1);
}

const fileEnv = parseEnvFile(fs.readFileSync(envPath, 'utf8'));
const childEnv = {
  ...fileEnv,
  ...process.env,
};

if (!childEnv.DATABASE_URL || !childEnv.DATABASE_URL.trim()) {
  console.error('[start:local] DATABASE_URL is missing in .env.');
  process.exit(1);
}

if (!childEnv.SESSION_TOKEN_SECRET || childEnv.SESSION_TOKEN_SECRET.trim().length < 32) {
  console.error('[start:local] SESSION_TOKEN_SECRET must be at least 32 characters in .env.');
  console.error(
    'Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"',
  );
  process.exit(1);
}

if (!childEnv.GEMINI_API_KEY || !childEnv.GEMINI_API_KEY.trim()) {
  console.warn(
    '[start:local] Warning: GEMINI_API_KEY is empty in .env. Auth and UI will start, but document embeddings and AI chat require a valid key.',
  );
}

console.log('[start:local] 1/5 Starting PostgreSQL + pgvector container (preserving existing volumes)...');
runSync('docker', ['compose', 'up', '-d', 'db'], 'docker compose up -d db');

console.log('[start:local] 2/5 Waiting for PostgreSQL readiness...');
let dbReady = false;
for (let attempt = 1; attempt <= 30; attempt += 1) {
  const probe = spawnSync(
    'docker',
    ['compose', 'exec', '-T', 'db', 'pg_isready', '-U', 'docuchat', '-d', 'docuchat'],
    {
      cwd: rootDir,
      stdio: 'ignore',
      env: childEnv,
    },
  );
  if (probe.status === 0) {
    dbReady = true;
    break;
  }
  await sleep(1000);
}

if (!dbReady) {
  console.error('[start:local] PostgreSQL did not become ready within 30 seconds.');
  console.error('Inspect container logs with: npm run db:logs');
  process.exit(1);
}

console.log('[start:local] 3/5 Building shared workspace package (@docuchat/shared)...');
runSync('npm', ['run', 'build', '--workspace', '@docuchat/shared'], 'shared build');

console.log('[start:local] 4/5 Checking Prisma Client and applying migrations...');
const schemaPath = path.join(rootDir, 'apps', 'api', 'prisma', 'schema.prisma');
const generatedClientPath = path.join(rootDir, 'node_modules', '.prisma', 'client', 'index.d.ts');
const needsPrismaGenerate =
  process.argv.includes('--generate') ||
  !fs.existsSync(generatedClientPath) ||
  fs.statSync(schemaPath).mtimeMs > fs.statSync(generatedClientPath).mtimeMs;

if (needsPrismaGenerate) {
  runSync('npm', ['run', 'prisma:generate'], 'prisma generate');
} else {
  console.log('[start:local] Prisma Client is up to date; skipping regenerate.');
}
runSync('npm', ['run', 'prisma:migrate'], 'prisma migrate deploy');

if (prepareOnly) {
  console.log('[start:local] Environment, database, and migrations are ready (--prepare-only).');
  process.exit(0);
}

console.log('[start:local] 5/5 Starting Express API and Next.js web app...');
const devSpawn = resolveSpawn('npm', ['run', 'dev']);
const devProc = spawn(devSpawn.bin, devSpawn.argv, {
  cwd: rootDir,
  stdio: 'inherit',
  env: childEnv,
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    devProc.kill(signal);
  });
}

devProc.on('exit', (code) => {
  process.exit(code ?? 0);
});
