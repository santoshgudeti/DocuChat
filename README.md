# DocuChat — ViralLens take-home

A TypeScript monorepo for a private, source-grounded document chat application.

## Stack

- Frontend: Next.js, React, TypeScript, Tailwind CSS
- Backend: Express, TypeScript, Zod
- Database: PostgreSQL with pgvector (Docker Compose)
- AI provider: Google Gemini API (`@google/genai`; generation model configured via environment; embeddings use `gemini-embedding-001`)
- ORM: Prisma (will be added with the database schema phase)

## Prerequisites

- Node.js 22 LTS or newer
- npm 10 or newer
- Docker Desktop or Docker Engine with Compose

## Local setup

1. Copy `.env.example` to `.env` and add your Gemini API key from Google AI Studio.
2. Start PostgreSQL with pgvector:

   ```bash
   npm run db:up
   ```

3. Install dependencies:

   ```bash
   npm install
   ```

4. Start the API and web app:

   ```bash
   npm run dev
   ```

5. Open the frontend at http://localhost:3000 and the API health endpoint at http://localhost:4000/health.

To stop the database: `npm run db:down`.

## Environment variables

See `.env.example`. Never commit `.env` or expose `GEMINI_API_KEY` to browser code. The Gemini key must only be read by the Express backend. The API loads the repository-root `.env` file.

## Current status

Phase 1 scaffold only. Authentication, database schema, ingestion, embeddings, retrieval, chat, citations, versioning and deletion are not implemented yet.

## Architecture decisions

- A monorepo keeps the required Next.js frontend and Express backend together while retaining separate deployable apps.
- PostgreSQL + pgvector keeps relational records and vector retrieval in one database for this assignment's scale.
- The Gemini SDK will be called from the backend only; API keys must never be sent to the client.
- The embedding dimension is initially configured as 768 to keep the pgvector index practical. Gemini Embedding supports configurable output dimensionality; use `RETRIEVAL_DOCUMENT` for uploaded chunks and `RETRIEVAL_QUERY` for user questions. The chosen dimension must remain identical for document and query embeddings. See the [Gemini JavaScript SDK](https://googleapis.github.io/js-genai/) and [Gemini Embedding announcement](https://developers.googleblog.com/en/gemini-embedding-available-gemini-api/).
