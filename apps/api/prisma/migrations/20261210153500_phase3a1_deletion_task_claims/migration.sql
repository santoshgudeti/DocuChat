-- Add durable claim-lease columns to storage_deletion_tasks for concurrent task coordination
ALTER TABLE "storage_deletion_tasks"
  ADD COLUMN "claim_owner" TEXT,
  ADD COLUMN "claim_expires_at" TIMESTAMP(3);

DROP INDEX "storage_deletion_tasks_completed_at_next_retry_at_idx";
CREATE INDEX "storage_deletion_tasks_claim_idx"
  ON "storage_deletion_tasks"("completed_at", "next_retry_at", "claim_expires_at");
