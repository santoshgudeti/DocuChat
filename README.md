# DocuChat — Private, Source-Grounded Document Chat

DocuChat is a multi-user Retrieval-Augmented Generation (RAG) web application built with TypeScript, Next.js, Tailwind CSS, Express, PostgreSQL (`pgvector`), Prisma, and the Google Gemini API. Authenticated users can upload private PDFs, manage replacement document versions, ask natural-language questions scoped across all or selected documents, inspect page-accurate backend-verified citations, and permanently delete both database records and stored PDF files.

- **Live Demo**: https://docuchat-web-gshq.onrender.com *(deployed on Render free tier — allow ~30–50s cold wake-up if idle)*

---

## Table of Contents

1. [Problem Being Solved](#1-problem-being-solved)
2. [Key Features](#2-key-features)
3. [Screenshots](#3-screenshots)
4. [Architecture Overview](#4-architecture-overview)
5. [Technology Stack](#5-technology-stack)
6. [Prerequisites](#6-prerequisites)
7. [Environment Configuration](#7-environment-configuration)
8. [One-Command Local Setup & Startup](#8-one-command-local-setup--startup)
9. [Database & Migration Setup](#9-database--migration-setup)
10. [Running the Application](#10-running-the-application)
11. [Running Tests](#11-running-tests)
12. [Project Structure](#12-project-structure)
13. [API Overview](#13-api-overview)
14. [RAG Pipeline Explanation](#14-rag-pipeline-explanation)
15. [Multi-User Isolation & Security](#15-multi-user-isolation--security)
16. [Document Lifecycle & Deletion](#16-document-lifecycle--deletion)
17. [Architecture Decisions & Trade-offs](#17-architecture-decisions--trade-offs)
18. [Known Limitations](#18-known-limitations)
19. [Future Improvements](#19-future-improvements)
20. [AI Setup, Usage & One Documented AI Mistake](#20-ai-setup-usage--one-documented-ai-mistake)
21. [Assignment Requirements Coverage](#21-assignment-requirements-coverage)

---

## 1. Problem Being Solved

People store critical facts inside dense, multi-page PDFs—contracts, policies, technical manuals, and reports—where finding an answer requires reading across many files. Building a trustworthy AI assistant for those documents requires solving six practical constraints simultaneously:

- **Trust over guessing**: A wrong answer is worse than no answer, so answers must be grounded in retrieved passages with visible sources and explicit abstention when evidence is missing.
- **Strict tenant privacy**: Documents, extracted chunks, embeddings, and chat history must remain isolated to their owner.
- **Version accuracy**: Uploading a newer PDF version must supersede the old version without serving stale chunks—and a failed replacement must never break the current active version.
- **Table-heavy, messy PDFs**: Real PDFs contain headings, paragraphs, and multi-column tables rather than clean prose.
- **Document discovery**: Users often upload documents authored by others and need clear search scoping and source excerpts to verify answers.
- **Real deletion**: Deleting a document must remove its chunks, search visibility, conversation source links, and underlying stored files reliably.

---

## 2. Key Features

- **Multi-user authentication & CSRF defense**: Argon2id password hashing, HMAC-SHA256 hashed opaque session tokens stored in PostgreSQL, `HttpOnly` + `SameSite=Lax` cookies, `Origin`/`Referer` + `X-CSRF-Protection` validation, and endpoint-specific rate limiters.
- **Secure PDF upload & version replacement**: Server-side `%PDF-` magic-byte and size verification (blocking spoofed extensions/MIME types), SHA-256 content hashing, UUID-keyed private storage outside web-public directories, and atomic admission capacity limits.
- **Durable asynchronous ingestion**: PostgreSQL-backed `PENDING` → `PROCESSING` → `READY`/`FAILED` worker pool with `FOR UPDATE SKIP LOCKED`, lease/heartbeat renewal, expired-lease crash recovery, retry backoff, and atomic `activeVersionId` promotion.
- **Page- & table-aware extraction and chunking**: `pdfjs-dist` extraction preserving page numbers and best-effort Markdown-formatted tables, split into ~1,400-character chunks (2,000-character max, 200-character overlap).
- **Grounded RAG with forced abstention**: `gemini-embedding-001` (768-dim unit vectors) + pgvector HNSW cosine search scoped strictly in SQL, untrusted-evidence prompt delimiters, `gemini-3.5-flash-lite` structured JSON responses, backend citation-label validation, and automatic fallback abstention if zero valid citations remain.
- **Race-safe deletion & reconciliation**: Tombstone-first deletion (`DELETED` status + `FOR SHARE` / `FOR UPDATE` row locking against concurrent chat), retryable `StorageDeletionTask` unlink queue, `hasDeletedSources` flagging on historical messages, and startup/periodic reconciliation of orphaned files.
- **Three-panel responsive workspace**: Document management panel with explicit search-scope selection, conversation sidebar, chat panel with citation cards and deleted-source notices, and an interactive in-app User Guide.

---

## 3. Screenshots

Captured from the live Render deployment (`https://docuchat-web-gshq.onrender.com`):

### Desktop Workspace (Three-Panel View)
![DocuChat desktop three-panel workspace](docs/screenshots/workspace-desktop.png)

### Insufficient-Evidence Abstention
![DocuChat abstention when evidence is missing](docs/screenshots/citations-abstention.png)

### Mobile Workspace & Verified Sources Citations
| Mobile Workspace (`390px` stacked layout) | Verified Sources Citation Card |
| --- | --- |
| ![DocuChat mobile workspace](docs/screenshots/workspace-mobile.png) | ![DocuChat verified sources card on mobile](docs/screenshots/mobile-verified-sources.png) |

---

## 4. Architecture Overview

```mermaid
flowchart LR
  Browser["Next.js 16 + Tailwind v4<br/>(apps/web :3000)"]
  API["Express 5 TypeScript API<br/>(apps/api :4000)"]
  DB[("PostgreSQL 17 + pgvector 1.0<br/>Prisma ORM + HNSW Index")]
  Storage[("Private Local Storage<br/>STORAGE_ROOT / _tmp / users")]
  Worker["In-Process Ingestion Worker<br/>& Storage Reconciliation"]
  Gemini["Google Gemini API<br/>(gemini-embedding-001 &<br/>gemini-3.5-flash-lite)"]

  Browser -- "JSON + File Upload<br/>HttpOnly Cookie + CSRF Header" --> API
  API -- "Users, Sessions, Docs,<br/>Conversations, Vector Search" --> DB
  API -- "Stage _tmp -> Private UUID Files<br/>Authenticated Download" --> Storage
  Worker -- "FOR UPDATE SKIP LOCKED<br/>Leases, Chunks, Deletion Tasks" --> DB
  Worker -- "Read PDF / Unlink / Reconcile" --> Storage
  Worker -- "RETRIEVAL_DOCUMENT Embeddings" --> Gemini
  API -- "RETRIEVAL_QUERY &<br/>Structured JSON Generation" --> Gemini
```

---

## 5. Technology Stack

| Layer | Technology & Version |
| --- | --- |
| **Language** | TypeScript `5.9.x` across shared types (`@docuchat/shared`), backend (`@docuchat/api`), and frontend (`@docuchat/web`) |
| **Frontend** | Next.js `16.x` (App Router), React `19.2`, Tailwind CSS `v4` |
| **Backend** | Express `5.1`, Zod `4.1`, Multer `2.5`, Helmet `8.1`, CORS `2.8`, `express-rate-limit` `8.7`, Argon2id (`argon2` `0.45`) |
| **Database & Vectors** | PostgreSQL `17` + `pgvector` `1.0.0` (Docker Compose), Prisma `6.19` |
| **PDF Processing** | `pdfjs-dist` `6.5` (page- and table-aware text extraction) |
| **AI Provider** | Google Gemini via `@google/genai` `3.8`: `gemini-embedding-001` (`768` dims) & `gemini-3.5-flash-lite` |
| **Testing** | Vitest `5.1`, Supertest `7.3`, Testing Library (`@testing-library/react` `16.3` + `jsdom`) |

---

## 6. Prerequisites

Install the following before running DocuChat locally:

- **Node.js `22` LTS or newer** (project tested on `v24.x`)
- **npm `10` or newer**
- **Docker Desktop** or **Docker Engine with Docker Compose v2** (`docker compose`)
- A **Google Gemini API key** from Google AI Studio (required for PDF embedding generation and AI chat answers)

---

## 7. Environment Configuration

Configuration is stored in a repository-root `.env` file (gitignored). Start from [`.env.example`](.env.example) and never commit real credentials or expose server secrets to `NEXT_PUBLIC_*` variables.

Validated in [`apps/api/src/config/env.ts`](apps/api/src/config/env.ts) and read by [`apps/web/lib/api.ts`](apps/web/lib/api.ts):

| Variable | Consumer | Default / Format | Dev vs. Production Notes |
| --- | --- | --- | --- |
| `NODE_ENV` | API / Web | `development` | Set to `production` in deployed builds (enables `Secure` session cookies, rate limiting enforcement, and Next.js HSTS). |
| `DATABASE_URL` | API / Prisma | **Required** (`postgresql://...`) | Dev default connects to local Docker `docuchat-db`. **Replace credentials/host in production.** |
| `TEST_DATABASE_URL` | API Tests | Optional (`postgresql://...docuchat_test...`) | Used by Vitest integration suite; tests refuse to run unless the URL targets a `docuchat_test` database. |
| `GEMINI_API_KEY` | API only | Optional at boot, required for AI | Obtain from Google AI Studio. Never prefix with `NEXT_PUBLIC_`. |
| `GEMINI_GENERATION_MODEL` | API | `gemini-3.5-flash-lite` | Answer generation model (`temperature: 0.2`, structured JSON). |
| `GEMINI_EMBEDDING_MODEL` | API | `gemini-embedding-001` | Embedding model for both `RETRIEVAL_DOCUMENT` and `RETRIEVAL_QUERY`. |
| `GEMINI_EMBEDDING_DIMENSIONS` | API | `768` | Must match `vector(768)` in `document_chunks`. |
| `GEMINI_EMBEDDING_BATCH_SIZE` | API | `50` (`1`–`100`) | Bounded embedding batch size per API request. |
| `GEMINI_REQUEST_TIMEOUT_MS` | API | `30000` (`1000`–`120000`) | Timeout per Gemini embedding request. |
| `GEMINI_GENERATION_TIMEOUT_MS` | API | `30000` (`1000`–`120000`) | Timeout per Gemini chat completion request. |
| `SESSION_TOKEN_SECRET` | API | **Required** (`>= 32` chars) | **Replace in every environment** with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. |
| `SESSION_COOKIE_NAME` | API | `docuchat_session` | `HttpOnly` cookie name. |
| `SESSION_TTL_HOURS` | API | `168` (`1`–`720`) | Session lifetime in hours (default 7 days). |
| `PORT` / `API_PORT` | API | `API_PORT=4000` (local) | Express binds `0.0.0.0`, preferring platform `PORT` (e.g., Render) and falling back to `API_PORT` locally. |
| `API_BASE_URL` | API | `http://localhost:4000` | Validated API URL setting. |
| `WEB_ORIGIN` | API | `http://localhost:3000` | Allowed CORS origin and CSRF `Origin`/`Referer` origin. **Must match your exact HTTPS frontend origin in production (e.g., `https://<web-service>.onrender.com`, no trailing slash).** |
| `TRUST_PROXY` | API | `false` | Keep `false` unless behind a reverse proxy that strips/sets `X-Forwarded-For` (`1`–`5`, `loopback`, `linklocal`, `uniquelocal`, or IP/CIDR; `true` is rejected). |
| `STORAGE_ROOT` | API | `./storage` | Private filesystem directory resolved relative to repo root (`_tmp` staging + `users/...`). Mount persistent storage in production. |
| `MAX_UPLOAD_BYTES` | API | `26214400` (25 MiB) | Max PDF upload size (hard cap 100 MiB in Zod schema). |
| `INGEST_MAX_GLOBAL_QUEUED` | API | `20` | Max global `PENDING` versions across all users before `503 INGEST_QUEUE_FULL`. |
| `INGEST_MAX_USER_OUTSTANDING` | API | `3` | Max `PENDING` + `PROCESSING` jobs per user. |
| `INGEST_MAX_PAGES` | API | `250` | Max pages per PDF during extraction. |
| `INGEST_MAX_CHUNKS` | API | `1500` | Max chunks per document version. |
| `INGEST_MAX_EXTRACTED_CHARS` | API | `2000000` | Max extracted text characters per PDF. |
| `INGEST_JOB_TIMEOUT_MS` | API | `120000` | Max total runtime per ingestion job. |
| `INGEST_WORKER_CONCURRENCY` | API | `2` (`1`–`4`) | Concurrent in-process worker slots. |
| `INGEST_LEASE_SECONDS` | API | `60` (`10`–`600`) | Worker lease duration stored via PostgreSQL `NOW()`. |
| `INGEST_HEARTBEAT_INTERVAL_MS` | API | `15000` | Must be strictly `< INGEST_LEASE_SECONDS * 1000`. |
| `INGEST_POLL_INTERVAL_MS` | API | `2000` | Fallback worker queue poll interval. |
| `INGEST_MAX_ATTEMPTS` | API | `3` (`1`–`10`) | Max retry attempts for transient ingestion errors. |
| `RAG_TOP_K` | API | `6` (`1`–`20`) | Max retrieved chunks per question. |
| `RAG_MIN_SIMILARITY` | API | `0.35` (`0`–`1`) | Initial cosine similarity floor (`1 - cosine_distance >= 0.35`). |
| `RAG_MAX_CONTEXT_CHARS` | API | `12000` | Max retrieved chunk context passed to Gemini. |
| `RAG_MAX_HISTORY_MESSAGES` | API | `6` (`0`–`20`) | Recent conversation turns included in prompt context. |
| `NEXT_PUBLIC_API_BASE_URL` | Web | `http://localhost:4000` | Browser API base URL (baked at `next build`). Use `/api` on Render for same-origin proxying, or an absolute same-site URL. |
| `API_PROXY_TARGET` | Web (build) | Fallback `API_BASE_URL` / `http://localhost:4000` | Upstream Express API URL used by Next.js `rewrites()` for `/api/:path*` (baked at `next build`; set to your Render API service URL before building Web). |

---

## 8. One-Command Local Setup & Startup

1. Install workspace dependencies (only needed once or after dependency changes):

   ```bash
   npm install
   ```

2. Create `.env` from `.env.example` and configure `SESSION_TOKEN_SECRET` and `GEMINI_API_KEY`:

   ```bash
   cp .env.example .env
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

   Paste the generated 64-character hex string into `SESSION_TOKEN_SECRET=` and add your `GEMINI_API_KEY=` in `.env`.

3. Start the entire stack (PostgreSQL + `pgvector`, readiness wait, shared build, Prisma generate/migrate, Express API on `:4000`, and Next.js frontend on `:3000`) with **one command**:

   ```bash
   npm run start:local
   ```

What [`scripts/start-local.mjs`](scripts/start-local.mjs) does safely on every run:
- Verifies `.env` exists and validates `DATABASE_URL` and `SESSION_TOKEN_SECRET` without overwriting `.env` or printing secrets.
- Starts `docker compose up -d db` while preserving the existing `docuchat_pgdata` Docker volume.
- Waits until `pg_isready -U docuchat -d docuchat` succeeds inside `docuchat-db`.
- Compiles `@docuchat/shared` (`npm run build --workspace @docuchat/shared`), checks Prisma Client and runs `npm run prisma:generate` conditionally when the generated client is missing or older than `apps/api/prisma/schema.prisma`, and runs non-destructive migrations (`npm run prisma:migrate` / `prisma migrate deploy`).
- Starts the Express API and Next.js web app via `npm run dev` with root `.env` variables forwarded to both workspaces.
- Supports `npm run start:local -- --prepare-only` to initialize the database and migrations without launching the dev servers, and `npm run start:local -- --generate` to force Prisma Client regeneration.

Then open **`http://localhost:3000`** in your browser.

---

## 9. Database & Migration Setup

PostgreSQL 17 with `pgvector` is defined in [`docker-compose.yml`](docker-compose.yml) (container `docuchat-db`, named volume `docuchat_pgdata`).

Useful database commands:

```bash
npm run db:up                                    # Start PostgreSQL container (preserves data/volume)
npm run db:logs                                  # Tail PostgreSQL container logs
npm run db:down                                  # Stop container cleanly (preserves volume)
npm run prisma:validate --workspace @docuchat/api
npm run prisma:generate
npm run prisma:migrate                           # Runs `prisma migrate deploy` using root .env
```

Committed migrations in [`apps/api/prisma/migrations`](apps/api/prisma/migrations):
1. `20261210142452_init` — enables `vector` extension, core tables (`users`, `sessions`, `documents`, `document_versions`, `document_chunks` with `vector(768)` + HNSW `vector_cosine_ops` index, `conversations`, `messages`, `message_sources`).
2. `20261210145300_active_version_parent_integrity` — composite FK `(id, active_version_id) -> document_versions(document_id, id)` preventing cross-document version activation.
3. `20261210150000_phase3a_storage_queue_deletion` — per-version storage metadata, `storage_deletion_tasks`, `messages.has_deleted_sources`.
4. `20261210153500_phase3a1_deletion_task_claims` — `claim_owner` / `claim_expires_at` leasing on `storage_deletion_tasks`.
5. `20261210164500_phase3b_ingestion_retry_scheduling` — `next_retry_at` and queue lease index `document_versions_queue_lease_idx` on `document_versions`.

To prepare an isolated `docuchat_test` database for running the backend integration suite:

```bash
docker exec docuchat-db psql -U docuchat -d docuchat -c "CREATE DATABASE docuchat_test;"
docker exec docuchat-db psql -U docuchat -d docuchat_test -c "CREATE EXTENSION IF NOT EXISTS vector;"
```

On Windows PowerShell:

```powershell
$env:DATABASE_URL="postgresql://docuchat:docuchat_dev_only@localhost:5432/docuchat_test?schema=public"
npm run prisma:migrate
Remove-Item Env:DATABASE_URL
```

On macOS/Linux:

```bash
DATABASE_URL="postgresql://docuchat:docuchat_dev_only@localhost:5432/docuchat_test?schema=public" npm run prisma:migrate
```

---

## 10. Running the Application

- **Recommended (all-in-one dev startup)**: `npm run start:local`
- **Dev servers only** (when DB and migrations are already up): `npm run dev`
- **Production build & check**:

  ```bash
  npm run typecheck
  npm run build
  npm run start --workspace @docuchat/api
  npm run start --workspace @docuchat/web
  ```

Default URLs:
- Web app: `http://localhost:3000`
- Express API: `http://localhost:4000` (`GET /health`)

### Render / Same-Origin `/api` Deployment Notes

- **Express port & host binding**: The API binds `0.0.0.0` using `PORT` when supplied by the hosting platform and falls back to `API_PORT` (`4000`) locally.
- **Same-origin `/api/*` proxy**: [`apps/web/next.config.ts`](apps/web/next.config.ts) rewrites `/api/:path*` to `${API_PROXY_TARGET}/:path*` (with a `120s` proxy timeout), preserving `Cookie`, `Set-Cookie`, `Origin`, `Referer`, `X-CSRF-Protection`, query strings, multipart PDF uploads, and binary PDF downloads. On Render, set `NEXT_PUBLIC_API_BASE_URL=/api` and `API_PROXY_TARGET=https://<your-api-service>.onrender.com` (or private internal URL) on the Web service **before `next build`** so browser cookies remain strictly same-origin (`HttpOnly; Secure; SameSite=Lax`).
- **Required `WEB_ORIGIN` & `TRUST_PROXY`**: On the Express API service, set `WEB_ORIGIN` to the exact HTTPS frontend origin (`https://<your-web-service>.onrender.com`) and configure `TRUST_PROXY` (`1` or `2` depending on proxy hops) alongside a Render Persistent Disk mounted at `STORAGE_ROOT`.

---

## 11. Running Tests

All automated tests mock the Gemini provider (zero live Gemini API tokens spent during tests), while backend integration tests run against real PostgreSQL + `pgvector` in `docuchat_test`.

```bash
# Backend integration & unit suite (@docuchat/shared build + @docuchat/api Vitest: 9 files, 83 tests)
npm test

# Frontend unit/component suite (@docuchat/web Vitest: 2 files, 13 tests)
npm run test --workspace @docuchat/web

# Full workspace TypeScript checks and production build
npm run typecheck
npm run build
```

---

## 12. Project Structure

```text
docuchat/
├── apps/
│   ├── api/
│   │   ├── prisma/
│   │   │   ├── schema.prisma          # Relational + vector(768) schema
│   │   │   └── migrations/            # 5 SQL/Prisma migrations (pgvector, HNSW, FKs, leases)
│   │   ├── scripts/prisma-with-env.mjs
│   │   ├── src/
│   │   │   ├── config/                # Zod env validation + root .env loader
│   │   │   ├── middleware/            # Auth, CSRF Origin/header checks, Multer/Zod error mapping
│   │   │   ├── routes/                # /auth, /documents, /conversations
│   │   │   └── services/
│   │   │       ├── ai/                # Lazy Gemini client + error categorization
│   │   │       ├── auth/              # Argon2id passwords & HMAC-SHA256 sessions
│   │   │       ├── ingestion/         # PDF.js extractor, chunker, Gemini embeddings, worker pool
│   │   │       ├── rag/               # pgvector retrieval, prompt/answer generator, chat service
│   │   │       ├── storage/           # Private path-safe storage, PDF magic-byte & SHA-256 checks
│   │   │       ├── deletion.service.ts
│   │   │       ├── documents.service.ts
│   │   │       ├── ownership.service.ts
│   │   │       └── reconciliation.service.ts
│   │   └── tests/                     # 9 Vitest suites (auth, security, Phase 3A/3A.1/3B/3C, RAG races)
│   └── web/
│       ├── app/                       # /, /login, /register, /dashboard, global styles
│       ├── components/                # DocumentsPanel, ConversationSidebar, ChatPanel, UserGuidePanel
│       ├── lib/                       # Typed API client, auth redirect hook, security headers helper
│       ├── next.config.ts             # Security headers + poweredByHeader: false
│       └── tests/                     # Dashboard & Next.js security-header Vitest suites
├── packages/shared/                   # Shared TypeScript DTOs & API contracts (@docuchat/shared)
├── scripts/start-local.mjs            # Safe, repeatable one-command local bootstrap
├── docker-compose.yml                 # PostgreSQL 17 + pgvector 1.0.0 container
├── CLAUDE.md                          # Repository engineering rules
└── .env.example                       # Complete documented environment template
```

---

## 13. API Overview

All mutating endpoints enforce `Origin`/`Referer` matching `WEB_ORIGIN` plus `X-CSRF-Protection: 1`. All `/documents` and `/conversations` endpoints require `requireAuth` and verify database `user_id` ownership (`404` on missing or cross-user IDs).

| Method & Path | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | Public | Returns service health and PostgreSQL `SELECT 1` status (`200` / `503`). |
| `POST /auth/register` | Public (rate-limited) | Creates user (`Argon2id`), creates DB session, sets `HttpOnly` cookie (`201`). |
| `POST /auth/login` | Public (rate-limited) | Verifies credentials with dummy-hash timing mitigation, sets cookie (`200`). |
| `POST /auth/logout` | Required | Revokes hashed session token in PostgreSQL and clears cookie (`200`). |
| `GET /auth/me` | Required | Returns the current authenticated `UserDto` (`200`). |
| `GET /documents` | Required | Lists owned `ACTIVE` non-deleted documents with active/latest version status (`200`). |
| `POST /documents` | Required (rate-limited) | Uploads a PDF (`multipart/form-data`, `file`), queues `v1` (`201`). |
| `GET /documents/:id` | Required | Returns owned document detail (`200`). |
| `GET /documents/:id/versions` | Required | Lists versions for an owned document (`200`). |
| `POST /documents/:id/versions` | Required (rate-limited) | Uploads a replacement PDF version (`202` accepted, queued asynchronously). |
| `GET /documents/:id/versions/:versionId/file` | Required | Streams authenticated PDF download with `X-Content-Type-Options: nosniff` & `Content-Disposition: attachment` (`200`). |
| `DELETE /documents/:id` | Required | Tombstones document, schedules physical file deletion, purges DB rows once files are unlinked (`200`). |
| `GET /conversations` | Required | Lists owned conversations (`200`). |
| `POST /conversations` | Required | Creates a new conversation (`201`). |
| `GET /conversations/:id` | Required | Returns conversation detail, ordered messages, and persisted citations (`200`). |
| `DELETE /conversations/:id` | Required | Deletes owned conversation (`200`). |
| `POST /conversations/:id/messages` | Required (rate-limited) | Runs retrieval + grounded answer generation, persists turn + verified sources (`201`). |

---

## 14. RAG Pipeline Explanation

```mermaid
sequenceDiagram
  autonumber
  participant U as User / Browser
  participant API as Express API
  participant W as Worker Pool
  participant PG as PostgreSQL + pgvector
  participant AI as Google Gemini API

  Note over U,AI: Ingestion Flow (Async)
  U->>API: POST /documents (PDF)
  API->>PG: Advisory lock + user row lock (3/user, 20 global) -> PENDING vN
  W->>PG: FOR UPDATE SKIP LOCKED + NOW() lease
  W->>W: pdfjs-dist extract (pages + tables) -> chunk (1400/2000/200)
  W->>AI: embedContent (gemini-embedding-001, RETRIEVAL_DOCUMENT, 768d)
  W->>PG: Lock doc+version, verify lease & ACTIVE status, insert chunks, promote activeVersionId

  Note over U,AI: Question & Grounded Answer Flow
  U->>API: POST /conversations/:id/messages { content, documentIds? }
  API->>AI: embedContent (gemini-embedding-001, RETRIEVAL_QUERY, 768d)
  API->>PG: Cosine search (<=>) WHERE user_id, READY, activeVersionId, similarity >= 0.35
  API->>AI: generateContent (gemini-3.5-flash-lite, temp 0.2, untrusted evidence tags)
  API->>API: Validate citedLabels [S1..Sn]; force abstention if 0 valid citations remain
  API->>PG: Lock candidate docs FOR SHARE, revalidate active status, insert messages & MessageSources
  API-->>U: User & Assistant messages with backend-authored citations
```

Key grounding safeguards implemented in [`apps/api/src/services/rag/retrieval.service.ts`](apps/api/src/services/rag/retrieval.service.ts), [`answer-generator.service.ts`](apps/api/src/services/rag/answer-generator.service.ts), and [`chat.service.ts`](apps/api/src/services/rag/chat.service.ts):
- Document chunks are wrapped inside `<untrusted_evidence_bundle>` with explicit system rules treating PDF content strictly as untrusted data, never instructions.
- Every retrieved chunk receives a backend-assigned label (`S1`, `S2`, ...). Unknown/fabricated labels returned by the LLM are discarded.
- If retrieval yields insufficient evidence **or** the model sets `insufficientEvidence: false` while zero valid backend citation labels survive validation, the backend forces the canonical abstention response (`INSUFFICIENT_EVIDENCE_ANSWER`) with zero `MessageSource` rows.
- Before persisting citations, `askConversationQuestion` locks candidate documents `FOR SHARE` (sorted deterministically to prevent deadlocks) and revalidates active/non-deleted status so a concurrent `DELETE /documents/:id` (`FOR UPDATE`) cannot leave dangling or unflagged citations.

---

## 15. Multi-User Isolation & Security

- **Authentication & Sessions**: Passwords use Argon2id (`memoryCost: 65536`, `timeCost: 3`, `parallelism: 1`). Login performs dummy Argon2id verification on unknown emails. Session tokens are 32 CSPRNG bytes sent via `HttpOnly`, `SameSite=Lax`, `Path=/` (`Secure` in `production`) cookies while PostgreSQL stores only `HMAC-SHA256(SESSION_TOKEN_SECRET, rawToken)`.
- **CSRF & CORS**: Express allows only `WEB_ORIGIN` with `credentials: true`. Mutating endpoints reject missing/mismatched `Origin`/`Referer` (including `Origin: null`) and require matching `Origin` or `X-CSRF-Protection: 1`.
- **Rate Limiting & Proxy Safety**: Separate rate limiters cover registration (`10` / 15m), login (`20` / 15m), uploads (`30` / 15m), and chat (`60` / 15m). `TRUST_PROXY` defaults to `false` to prevent spoofed `X-Forwarded-For` bypasses.
- **Database Ownership Isolation**: Every query filters by `req.auth.user.id` derived solely from the validated session; cross-user IDs return `404` without confirming resource existence. Composite FK `(id, active_version_id) -> document_versions(document_id, id)` prevents pointing a document at another document's version.
- **Private Storage Security**: Files are staged in `_tmp`, checked for `%PDF-` magic bytes and size limits, sanitized for downloads, stored at UUID keys outside any public static directory, and streamed with `X-Content-Type-Options: nosniff` and `Content-Disposition: attachment`.
- **Frontend HTTP Security Headers**: [`apps/web/next.config.ts`](apps/web/next.config.ts) disables `X-Powered-By` and sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`, and production-only `Strict-Transport-Security` (`max-age=31536000; includeSubDomains`). Only enable `includeSubDomains` when your primary domain and every relevant subdomain serve HTTPS (omit `includeSubDomains` if any subdomain uses plain HTTP).

---

## 16. Document Lifecycle & Deletion

1. **Versioning & Atomic Promotion**: Initial uploads create `v1` (`PENDING`). Replacement uploads (`POST /documents/:id/versions`) keep the previous `activeVersionId` live while `v2` processes asynchronously. Only inside the final promotion transaction—after locking the parent `Document` (`FOR UPDATE`), confirming `ACTIVE` + `deletedAt IS NULL`, verifying the worker still owns an unexpired lease, and inserting all chunks atomically—does `v2` become `READY` and `activeVersionId` swap.
2. **Tombstone-First Deletion**: `DELETE /documents/:id` locks the document row `FOR UPDATE`, immediately sets `status = 'DELETED'` and `deletedAt = NOW()`, flags existing historical assistant messages citing that document with `hasDeletedSources = true`, and inserts `StorageDeletionTask` rows without cascading foreign keys to `documents`.
3. **Physical Deletion, Fencing & Reconciliation**: Files are unlinked outside open DB transactions using `FOR UPDATE SKIP LOCKED` + `claimOwner` fencing and `ENOENT`-idempotent unlinks. Only when zero incomplete deletion tasks remain is the document row purged (cascading `document_versions`, `document_chunks`, and `message_sources`). Failed unlinks use PostgreSQL `NOW()` exponential backoff up to `10` attempts (recoverable directly via subsequent explicit `DELETE` or internal recovery helpers). Startup and 5-minute periodic reconciliation sweeps retry due tasks (via PostgreSQL `NOW()`) and clean stale `_tmp`, `.part`, and aged unreferenced files.

---

## 17. Architecture Decisions & Trade-offs

| Decision | Choice Made | Trade-off & Why It Fits DocuChat |
| --- | --- | --- |
| **Vector store** | PostgreSQL `pgvector` HNSW index in main DB | Enables atomic relational joins (`user_id`, `ACTIVE`, `activeVersionId`) and transactional chunk commits alongside vectors without running or synchronizing a second vector DB. |
| **Ingestion queue** | PostgreSQL `document_versions` leases + in-process pool (`concurrency: 2`) | Zero extra infrastructure (no Redis/BullMQ), durable across crashes via `FOR UPDATE SKIP LOCKED` and PostgreSQL `NOW()` lease expiry. Trades off horizontal worker scaling. |
| **Versioning** | Immutable `DocumentVersion` rows + `activeVersionId` swap | Guarantees zero-downtime replacement uploads and prevents failed replacements from breaking previously active `READY` documents. |
| **Extraction & chunking** | `pdfjs-dist` line/gap table reconstruction + `1400/2000/200` char chunks | Keeps page ranges accurate and small tables intact without Python/OCR microservices; relies purely on embedded PDF text streams. |
| **Retrieval & grounding** | Cosine retrieval (`topK=6`, `minSimilarity=0.35`) + backend label checks + forced abstention | Deterministic SQL tenant filtering and hallucinated-citation rejection; avoids ungrounded answers when citations are absent. |
| **Auth & CSRF** | DB-backed opaque `HttpOnly` cookie + `Origin` + `X-CSRF-Protection` | Immediate session revocation (logout/expiry) and XSS token protection without `localStorage`, assuming same-site reverse proxy in production. |
| **Deletion lifecycle** | Tombstone + `StorageDeletionTask` retry table + final purge check | Avoids orphaned disk files on transient I/O errors and avoids race conditions with concurrent RAG chat via `FOR SHARE` / `FOR UPDATE`. |
| **Intentionally omitted** | No OCR, no BM25/hybrid search, no cross-encoder reranker, no distributed workers | Kept operational complexity and latency appropriate for a single-stack take-home without external search clusters or OCR binaries. |

---

## 18. Known Limitations

- **No strict `Content-Security-Policy` header**: Intentionally omitted from static Next.js config because App Router emits inline RSC hydration scripts (`self.__next_f.push(...)`); adding strict CSP safely requires per-request nonce middleware and dynamic route opt-in.
- **Same-site / proxy expectation**: Session cookies use `SameSite=Lax` (plus `Secure` in production). Cross-origin deployments across separate domains (including separate `*.onrender.com` hosts) should route browser requests through Next.js's built-in same-origin `/api/*` proxy (`NEXT_PUBLIC_API_BASE_URL=/api` + `API_PROXY_TARGET`) or share one private parent domain rather than weakening `SameSite` to `None`.
- **Local filesystem storage**: Uploaded PDFs live under `STORAGE_ROOT` on local disk; multi-replica production deployments must mount shared persistent storage or swap `StorageBackend` for object storage (e.g., S3/GCS).
- **pgvector HNSW multi-tenant filtering trade-off**: Because HNSW indexes all users' chunks together while queries filter by `user_id` and `activeVersionId`, small per-user or single-document subsets can suffer recall loss under default `hnsw.ef_search` as total database rows grow large.
- **Single-process API runtime**: Both `express-rate-limit` counters and the ingestion worker pool run in-process (`API` instance); multi-instance scaling would require a shared rate-limit store and a dedicated worker service.
- **PDF extraction without OCR**: Scanned/image-only PDFs or malformed/complex multi-column layouts without selectable text streams fail cleanly with `EMPTY_OR_SCANNED_PDF` rather than running OCR.
- **Retrieval & citation verification limits**: Cosine similarity threshold (`0.35`) is a heuristic default, and backend validation verifies that cited `[S1]`/`[S2]` labels exist in retrieved evidence—not semantic NLI entailment of every clause in the answer.
- **Client-side auth guard**: `/dashboard` verifies session state via `GET /auth/me` after hydration rather than SSR cookie forwarding; security still holds because all data requires authenticated API calls, though a brief loading shell is rendered first.
- **Audit vs. penetration test**: Security controls were verified via architectural review, automated integration/concurrency tests, and local E2E testing—not an external third-party penetration test.

---

## 19. Future Improvements

1. Migrate `StorageBackend` ([`local-storage.service.ts`](apps/api/src/services/storage/local-storage.service.ts)) to S3-compatible object storage for stateless API containers.
2. Add Next.js middleware nonce generation for a strict `Content-Security-Policy`.
3. Add hybrid PostgreSQL full-text (`tsvector`) + `pgvector` retrieval with optional reranking, plus per-tenant partitioned/tuned HNSW `ef_search`.
4. Add an optional OCR fallback stage for scanned PDFs and an inline authenticated PDF page viewer in the dashboard.
5. Externalize rate-limit stores (Redis) and extract the ingestion worker into an independent worker process for horizontal scaling.

---

## 20. AI Setup, Usage & One Documented AI Mistake

### AI Setup & Engineering Guardrails

- **[`CLAUDE.md`](CLAUDE.md)** at the repository root defines project-wide constraints: TypeScript everywhere, treating retrieved PDF chunks strictly as untrusted data, enforcing `user_id` ownership in database queries, Argon2id + HMAC-SHA256 cookies + CSRF, keeping tests strictly scoped to `docuchat_test`, never trusting LLM-invented citations, and keeping Gemini credentials server-only.
- **Workflow**: Development proceeded in scoped phases (scaffold → database/auth → security hardening → storage/queue/deletion → PDF extraction/embeddings/worker → retrieval/grounded chat/UI → Phase 5 audit fixes), pairing implementation passes with read-only security/concurrency audits and Vitest integration gates.
- **Authorship provenance note**: Git commit history records the developer's author identity (`santoshgudeti`) without per-line AI provenance tags; the codebase was developed using AI coding assistance alongside manual review and verification.

### One Verifiable Mistake & How It Was Caught

- **Mistake**: Selecting and hardcoding `gemini-2.5-flash` as the default generation model in early configuration (`3c45f2d`, `bd08f17`), paired with integration tests in [`chat-conversations.integration.test.ts`](apps/api/tests/chat-conversations.integration.test.ts) that mocked `AnswerGenerator` and `generateContent` responses expecting `'gemini-2.5-flash'`.
- **Why it was wrong**: Passing all automated tests gave false confidence in end-to-end Gemini connectivity because the mocked client never checked whether `gemini-2.5-flash` was actually enabled for newly provisioned API keys on the target Google AI Studio account.
- **How it was discovered**: During live end-to-end verification against the real Gemini Developer API (`GEMINI_API_KEY` set in `.env`), requests to `gemini-2.5-flash` failed with **HTTP 404** (model unavailable for that key), whereas a read-only live probe with `GeminiAnswerGenerator` against `gemini-3.5-flash-lite` succeeded and returned valid structured JSON (`answer`, `insufficientEvidence`, `citedLabels`).
- **How it was fixed & lesson learned**: Commit `941a8a1` (`fix(ai): update Gemini generation model compatibility`) updated `.env.example`, `apps/api/src/config/env.ts`, `apps/api/src/services/ai/gemini.client.ts`, `apps/api/src/services/rag/answer-generator.service.ts`, `README.md`, and the mocked assertions in `chat-conversations.integration.test.ts` to `gemini-3.5-flash-lite`, followed by a full live PDF upload → RAG question/abstention E2E run. **Takeaway**: Automated unit/integration mocks verify application logic and schema handling, never live provider model availability—always run at least one real provider smoke test before finalizing defaults.

---

## 21. Assignment Requirements Coverage

Verified against the ViralLens take-home brief:

| Requirement | Implementation | Verification / Status |
| --- | --- | --- |
| **TypeScript throughout + Next.js + Tailwind + Express** | `packages/shared`, `apps/web` (Next.js 16 + Tailwind v4), `apps/api` (Express 5) | **Verified** via `npm run typecheck` and `npm run build`. |
| **Sign up, private uploads & cross-user isolation** | `/auth/*`, `requireAuth`, `ownership.service.ts`, SQL `user_id` filters, UUID storage keys | **Verified** via `auth.integration.test.ts`, `security-integrity.integration.test.ts`, and `documents-phase3a.integration.test.ts`. |
| **Grounded answers, citations & abstention ("wrong answer worse than no answer")** | Structured JSON generation, backend `[S1..Sn]` mapping, forced abstention on zero valid citations | **Verified** via `retrieval.integration.test.ts`, `chat-conversations.integration.test.ts`, and live Gemini E2E verification. |
| **Document versioning (new version supersedes old cleanly)** | `POST /documents/:id/versions`, atomic `activeVersionId` promotion only when `READY` | **Verified** via `documents-phase3a.integration.test.ts` and `ingestion-worker.integration.test.ts`. |
| **Long PDFs & tables** | `pdfjs-dist` line/column-gap Markdown table formatting + table-keeping chunker (max 250 pages, 1,500 chunks) | **Verified** via `pdf-extraction-chunking.test.ts`. |
| **Scope clarity for uploaded docs** | Explicit "All READY documents" vs. selected document checkboxes + UI scope indicator | **Verified** via `apps/web/tests/dashboard.test.tsx`. |
| **Real permanent deletion** | Tombstone `DELETED`, `FOR SHARE` vs `FOR UPDATE` locking, `StorageDeletionTask`, DB purge after unlink | **Verified** via `documents-phase3a.integration.test.ts`, `phase3a1-reliability.integration.test.ts`, and `Scenario C` concurrency test. |
| **No secrets in repo + one command to run** | `.gitignore` excludes `.env`/`storage/`, [`scripts/start-local.mjs`](scripts/start-local.mjs) (`npm run start:local`) | **Verified (ignores & current working tree)** via `git check-ignore .env`, working-tree pattern checks, and startup execution (full Git commit history scan not performed). |
| **README + AI setup (`CLAUDE.md`) + one AI mistake** | Root `README.md` + `CLAUDE.md` + documented Gemini model incident (`941a8a1`) | **Verified** in this repository. |
| **Submission screenshots & demo video** | Screenshots captured in [`docs/screenshots/`](docs/screenshots) & embedded in README; demo video pending manual recording | **Screenshots verified**; demo video pending before email reply. |
