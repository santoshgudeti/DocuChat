-- 1. Add per-version metadata and worker lease/recovery columns as nullable/defaulted first
ALTER TABLE "document_versions"
  ADD COLUMN "original_filename" TEXT,
  ADD COLUMN "mime_type" TEXT,
  ADD COLUMN "file_size" INTEGER,
  ADD COLUMN "started_at" TIMESTAMP(3),
  ADD COLUMN "heartbeat_at" TIMESTAMP(3),
  ADD COLUMN "lease_owner" TEXT,
  ADD COLUMN "lease_expires_at" TIMESTAMP(3),
  ADD COLUMN "attempt_count" INTEGER NOT NULL DEFAULT 0;

-- 2. Safely backfill per-version metadata from parent documents
UPDATE "document_versions" AS dv
SET
  "original_filename" = COALESCE(d."original_filename", 'unknown.pdf'),
  "mime_type" = COALESCE(d."mime_type", 'application/pdf'),
  "file_size" = COALESCE(d."file_size", 0)
FROM "documents" AS d
WHERE dv."document_id" = d."id"
  AND (dv."original_filename" IS NULL OR dv."mime_type" IS NULL OR dv."file_size" IS NULL);

-- Safe fallback for any record without a valid parent match
UPDATE "document_versions"
SET
  "original_filename" = COALESCE("original_filename", 'unknown.pdf'),
  "mime_type" = COALESCE("mime_type", 'application/pdf'),
  "file_size" = COALESCE("file_size", 0)
WHERE "original_filename" IS NULL OR "mime_type" IS NULL OR "file_size" IS NULL;

-- 3. Enforce NOT NULL only after backfill is complete
ALTER TABLE "document_versions"
  ALTER COLUMN "original_filename" SET NOT NULL,
  ALTER COLUMN "mime_type" SET NOT NULL,
  ALTER COLUMN "file_size" SET NOT NULL;

CREATE INDEX "document_versions_queue_lease_idx"
  ON "document_versions"("processing_status", "lease_expires_at", "created_at");

-- 4. Create decoupled StorageDeletionTask table (intentionally no FK cascade to documents or document_versions)
CREATE TABLE "storage_deletion_tasks" (
  "id" UUID NOT NULL,
  "document_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "storage_key" TEXT NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "last_error" TEXT,
  "completed_at" TIMESTAMP(3),
  "next_retry_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "storage_deletion_tasks_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "storage_deletion_tasks_storage_key_key" ON "storage_deletion_tasks"("storage_key");
CREATE INDEX "storage_deletion_tasks_completed_at_next_retry_at_idx" ON "storage_deletion_tasks"("completed_at", "next_retry_at");
CREATE INDEX "storage_deletion_tasks_document_id_completed_at_idx" ON "storage_deletion_tasks"("document_id", "completed_at");

-- 5. Preserve conversations/messages on document deletion while flagging deleted sources
ALTER TABLE "messages"
  ADD COLUMN "has_deleted_sources" BOOLEAN NOT NULL DEFAULT false;
