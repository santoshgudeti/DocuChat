# DocuChat — ViralLens take-home

A TypeScript monorepo for a private, source-grounded document chat application using PostgreSQL + `pgvector`, Prisma, Express, Next.js, Tailwind CSS, and Google Gemini.

## Stack

- **Frontend**: Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS v4
- **Backend**: Express 5, TypeScript (`NodeNext`), Zod, Argon2id (`argon2`), `express-rate-limit`, Helmet, CORS
- **Database**: PostgreSQL 17 with `pgvector` 1.0.0 (Docker Compose)
- **ORM**: Prisma 6 (`@prisma/client` + SQL migrations for `pgvector` extension and HNSW index)
- **AI provider (future phases)**: Google Gemini API (`@google/genai`; `gemini-3.5-flash-lite` and `gemini-embedding-001` at 768 dimensions)
- **Testing**: Vitest + Supertest against an isolated `docuchat_test` database

## Prerequisites

- Node.js 22 LTS or newer (verified on Node `v24.16.0`)
- npm 10 or newer (verified on npm `11.13.0`)
- Docker Desktop or Docker Engine with Compose

## Environment setup

1. Copy `.env.example` to `.env`:

   ```bash
   cp .env.example .env
   ```

2. Set `SESSION_TOKEN_SECRET` in `.env` to a cryptographically random 64-character hex secret:

   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

3. Keep `DATABASE_URL` (and optional `TEST_DATABASE_URL`) aligned with `docker-compose.yml`. Add `GEMINI_API_KEY` when running AI phases (never commit `.env` or expose secrets to browser code).

## Database startup

Start PostgreSQL 17 + `pgvector`:

```bash
npm run db:up
```

To view database logs or stop the container (preserving volumes):

```bash
npm run db:logs
npm run db:down
```

## Prisma migration commands

Prisma commands load the repository-root `.env` automatically via `apps/api/scripts/prisma-with-env.mjs`:

```bash
# Validate Prisma schema
npm run prisma:validate --workspace @docuchat/api

# Generate Prisma Client
npm run prisma:generate

# Apply committed migrations to DATABASE_URL
npm run prisma:migrate
```

For an isolated test database (`docuchat_test`), ensure the database exists and run:

```bash
DATABASE_URL="postgresql://docuchat:docuchat_dev_only@localhost:5432/docuchat_test?schema=public" npm run prisma:migrate
```

## Development startup

1. Install workspace dependencies:

   ```bash
   npm install
   ```

2. Run typecheck and build (compiles `@docuchat/shared` first):

   ```bash
   npm run typecheck
   npm run build
   ```

3. Start the Express API (`http://localhost:4000`) and Next.js web app (`http://localhost:3000`):

   ```bash
   npm run dev
   ```

## Authentication architecture

- **`POST /auth/register`**: Validates `email`, `password` (8–128 chars), and optional `name` via Zod; normalizes email (`trim().toLowerCase()`); rejects duplicate accounts (`409`); hashes passwords with Argon2id (`memoryCost: 65536`, `timeCost: 3`, `parallelism: 1`); creates user and session; sets an `HttpOnly` session cookie (`201`).
- **`POST /auth/login`**: Validates credentials; executes constant-style Argon2id verification even when the email does not exist; returns generic `401 Invalid email or password.` on failure; issues a new session cookie (`200`).
- **`POST /auth/logout`**: Revokes the hashed session in PostgreSQL and clears the cookie (`200`).
- **`GET /auth/me`**: Protected by `requireAuth`; returns the authenticated user profile (`200`) or `401`.
- **`GET /documents` & `GET /documents/:id`**: Phase 2 read-only ownership-scoped routes backed by `requireAuth` and `ownership.service.ts`. Requests for missing or cross-user records return `404` without leaking existence.
- **Frontend (`apps/web`)**: `/register`, `/login`, and `/dashboard` communicate with Express using `credentials: 'include'` and `X-CSRF-Protection: 1` (no `localStorage` usage).

## Session security decisions

- **Opaque CSPRNG tokens**: 32 random bytes (`base64url`) are sent in the `HttpOnly` cookie while only `HMAC-SHA256(SESSION_TOKEN_SECRET, rawToken)` is persisted in `sessions.token_hash`.
- **Cookie flags**: `HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` in `production`, and bounded `Max-Age` (`SESSION_TTL_HOURS`, default 168h). Expired sessions are rejected and deleted on lookup.
- **CSRF defense-in-depth**: Beyond `SameSite=Lax`, all mutating requests (`POST`, `PUT`, `PATCH`, `DELETE`, including `/auth/login` and `/auth/register`) enforce `Origin` / `Referer` matching `WEB_ORIGIN` (rejecting `Origin: null`) and require either matching `Origin` or `X-CSRF-Protection: 1`.
- **Independent rate limiting & proxy trust**: `POST /auth/register` (10 req / 15 min) and `POST /auth/login` (20 req / 15 min) use independent `express-rate-limit` instances. `TRUST_PROXY` defaults to `false` so forged `X-Forwarded-For` headers cannot rotate rate-limit identity; set `TRUST_PROXY` explicitly (e.g., `1`, `loopback`, or an explicit IP/CIDR — never `true`) only when deployed behind a reverse proxy that strips/overwrites forwarded headers.

## Database schema overview

Defined in [apps/api/prisma/schema.prisma](apps/api/prisma/schema.prisma) and migrations ([20261210142452_init](apps/api/prisma/migrations/20261210142452_init/migration.sql), [20261210145300_active_version_parent_integrity](apps/api/prisma/migrations/20261210145300_active_version_parent_integrity/migration.sql)):

- `users`: accounts (`id`, normalized `email`, `password_hash`, `name`).
- `sessions`: opaque session hashes (`token_hash`, `user_id`, `expires_at`, `last_used_at`).
- `documents`: user-owned documents (`user_id`, `title`, metadata, `status`, `active_version_id`, `deleted_at`), with a SQL-enforced composite FK `(id, active_version_id) -> document_versions(document_id, id)` (`ON DELETE SET NULL ("active_version_id")`) so a document can never point to another document's version.
- `document_versions`: immutable document versions (`document_id`, `version_number`, `storage_key`, `content_hash`, `processing_status`).
- `document_chunks`: extracted page-scoped chunks with `embedding vector(768)` and an HNSW `vector_cosine_ops` index.
- `conversations`, `messages`, `message_sources`: user-owned chat history and backend-persisted chunk citations.

## How to run tests

Integration tests use Vitest + Supertest against `TEST_DATABASE_URL` (explicitly guarded to require `docuchat_test` so the main `docuchat` database is never mutated by tests):

```bash
npm test
```

## Current status & known limitations

- **Implemented (Phases 1–2)**: Monorepo scaffold, PostgreSQL 17 + `pgvector 1.0.0`, Prisma schema + initial migration, Argon2id registration/login, hashed opaque cookie sessions, CSRF & rate limiting, ownership enforcement, Next.js auth pages + dashboard shell, and automated auth/isolation tests.
- **Not yet implemented (later phases)**: PDF upload & local/object storage, table-aware PDF extraction & chunking, Gemini embeddings & HNSW vector retrieval, RAG chat & citations, document version replacement, and full deletion cleanup.
- **Known limitations**: Rate limiting uses in-memory storage (replace with Redis store if scaling across multiple API instances); frontend session verification runs client-side in `/dashboard` after hydration rather than via Next.js SSR proxy cookies.
