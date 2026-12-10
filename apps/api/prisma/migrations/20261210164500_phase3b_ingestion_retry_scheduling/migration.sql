-- Add retry scheduling timestamp for transient ingestion backoff and update queue claim index
ALTER TABLE "document_versions"
  ADD COLUMN "next_retry_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

DROP INDEX "document_versions_queue_lease_idx";
CREATE INDEX "document_versions_queue_lease_idx"
  ON "document_versions"("processing_status", "next_retry_at", "lease_expires_at", "created_at");
