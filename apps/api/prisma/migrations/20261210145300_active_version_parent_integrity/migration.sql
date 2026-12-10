-- Add composite unique index on document_versions(document_id, id) so composite FKs can reference it.
CREATE UNIQUE INDEX "document_versions_document_id_id_key" ON "document_versions"("document_id", "id");

-- Enforce at the PostgreSQL level that documents.active_version_id can only reference a
-- document_versions row belonging to the same parent document.
-- PostgreSQL 15+ column-scoped ON DELETE SET NULL clears only active_version_id when a version is deleted.
ALTER TABLE "documents"
ADD CONSTRAINT "documents_id_active_version_id_fkey"
FOREIGN KEY ("id", "active_version_id")
REFERENCES "document_versions"("document_id", "id")
ON DELETE SET NULL ("active_version_id")
ON UPDATE CASCADE;
