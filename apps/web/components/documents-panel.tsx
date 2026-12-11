'use client';

import type { DocumentSummaryDto, DocumentVersionDto, ProcessingStatus } from '@docuchat/shared';
import { useRef, useState, type ChangeEvent, type FormEvent } from 'react';

export interface DocumentsPanelProps {
  documents: DocumentSummaryDto[];
  selectedDocumentIds: string[];
  uploading: boolean;
  polling: boolean;
  uploadError: string | null;
  actionError: string | null;
  busyDocumentId: string | null;
  onUpload: (file: File, title?: string) => Promise<boolean>;
  onReplace: (documentId: string, file: File) => Promise<void>;
  onDownload: (document: DocumentSummaryDto, version: DocumentVersionDto) => Promise<void>;
  onDelete: (documentId: string) => Promise<void>;
  onToggleDocumentScope: (documentId: string) => void;
  onClearDocumentScope: () => void;
}

const STATUS_BADGE_CLASSES: Record<ProcessingStatus, string> = {
  PENDING: 'border-amber-200 bg-amber-50 text-amber-800',
  PROCESSING: 'border-blue-200 bg-blue-50 text-blue-800',
  READY: 'border-emerald-200 bg-emerald-50 text-emerald-800',
  FAILED: 'border-red-200 bg-red-50 text-red-800',
};

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function DocumentsPanel({
  documents,
  selectedDocumentIds,
  uploading,
  polling,
  uploadError,
  actionError,
  busyDocumentId,
  onUpload,
  onReplace,
  onDownload,
  onDelete,
  onToggleDocumentScope,
  onClearDocumentScope,
}: DocumentsPanelProps) {
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const replaceInputRefs = useRef<Record<string, HTMLInputElement | null>>({});

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  async function handleUploadSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedFile || uploading) return;

    const succeeded = await onUpload(selectedFile, title);
    if (succeeded) {
      setSelectedFile(null);
      setTitle('');
      if (uploadInputRef.current) {
        uploadInputRef.current.value = '';
      }
    }
  }

  async function handleReplaceFileChange(
    documentId: string,
    event: ChangeEvent<HTMLInputElement>,
  ) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    await onReplace(documentId, file);
  }

  async function handleConfirmDelete(documentId: string) {
    await onDelete(documentId);
    setConfirmDeleteId((current) => (current === documentId ? null : current));
  }

  return (
    <section
      id="documents-section"
      aria-labelledby="documents-heading"
      className="flex min-w-0 flex-col rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
        <div>
          <h2 id="documents-heading" className="text-base font-semibold text-slate-900">
            Documents
          </h2>
          <p className="text-xs text-slate-500">
            Private PDFs ({documents.length})
          </p>
        </div>

        <div className="flex items-center gap-2">
          {polling ? (
            <span
              role="status"
              className="rounded-full bg-blue-50 px-2.5 py-0.5 text-xs font-medium text-blue-700"
            >
              Syncing status…
            </span>
          ) : null}
          {selectedDocumentIds.length > 0 ? (
            <button
              type="button"
              onClick={onClearDocumentScope}
              className="rounded-md border border-slate-200 px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Clear filter ({selectedDocumentIds.length})
            </button>
          ) : null}
        </div>
      </div>

      <form onSubmit={handleUploadSubmit} className="mt-3 space-y-2.5 border-b border-slate-100 pb-4">
        <div>
          <label htmlFor="pdf-upload-input" className="block text-xs font-medium text-slate-700">
            Upload PDF
          </label>
          <input
            ref={uploadInputRef}
            id="pdf-upload-input"
            type="file"
            accept="application/pdf,.pdf"
            disabled={uploading}
            onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
            className="mt-1 block w-full text-xs text-slate-700 file:mr-2.5 file:rounded-md file:border file:border-slate-300 file:bg-slate-50 file:px-2.5 file:py-1.5 file:text-xs file:font-medium file:text-slate-700 hover:file:bg-slate-100"
          />
        </div>

        <div>
          <label htmlFor="pdf-title-input" className="block text-xs font-medium text-slate-700">
            Title (optional)
          </label>
          <input
            id="pdf-title-input"
            type="text"
            maxLength={200}
            value={title}
            disabled={uploading}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="e.g. Q1 Financial Report"
            className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm text-slate-900 focus:border-blue-600 focus:outline-none disabled:bg-slate-50"
          />
        </div>

        {uploadError ? (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
          >
            {uploadError}
          </div>
        ) : null}

        <button
          type="submit"
          disabled={uploading || !selectedFile}
          className="w-full rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {uploading ? 'Uploading PDF…' : 'Upload PDF'}
        </button>
      </form>

      {actionError ? (
        <div
          role="alert"
          className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
        >
          {actionError}
        </div>
      ) : null}

      <div className="mt-3 flex-1 space-y-2.5 overflow-y-auto pr-0.5">
        {documents.length === 0 ? (
          <p className="rounded-xl border border-dashed border-slate-200 px-3 py-6 text-center text-xs text-slate-500">
            No PDFs uploaded yet. Upload a document to start grounded Q&amp;A.
          </p>
        ) : (
          documents.map((doc) => {
            const latest = doc.latestVersion ?? doc.activeVersion ?? null;
            const status: ProcessingStatus = latest?.processingStatus ?? 'PENDING';
            const downloadVersion = doc.activeVersion ?? doc.latestVersion ?? null;
            const isBusy = busyDocumentId === doc.id;
            const isReadyForChat = doc.activeVersion?.processingStatus === 'READY';
            const isScoped = selectedDocumentIds.includes(doc.id);
            const isInFlight = status === 'PENDING' || status === 'PROCESSING';
            const showingReplacementNote =
              Boolean(doc.activeVersion) &&
              Boolean(doc.latestVersion) &&
              doc.activeVersion!.id !== doc.latestVersion!.id;

            return (
              <article
                key={doc.id}
                className="rounded-xl border border-slate-200 bg-slate-50/50 p-3 text-sm"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <input
                        id={`scope-${doc.id}`}
                        type="checkbox"
                        checked={isScoped}
                        disabled={!isReadyForChat}
                        onChange={() => onToggleDocumentScope(doc.id)}
                        aria-label={`Scope chat to ${doc.title}`}
                        className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-600 disabled:opacity-40"
                      />
                      <label
                        htmlFor={`scope-${doc.id}`}
                        className="truncate font-medium text-slate-900"
                        title={doc.title}
                      >
                        {doc.title}
                      </label>
                    </div>
                    <p className="mt-0.5 truncate pl-6 text-xs text-slate-500" title={doc.originalFilename}>
                      {doc.originalFilename} · {formatFileSize(latest?.fileSize ?? doc.fileSize)}
                      {latest?.pageCount ? ` · ${latest.pageCount} pages` : ''}
                      {latest ? ` · v${latest.versionNumber}` : ''}
                    </p>
                  </div>

                  <span
                    className={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${STATUS_BADGE_CLASSES[status]}`}
                  >
                    {status}
                  </span>
                </div>

                {showingReplacementNote ? (
                  <p className="mt-2 rounded-md bg-white px-2 py-1 text-xs text-slate-600">
                    Active v{doc.activeVersion!.versionNumber} remains searchable while v
                    {doc.latestVersion!.versionNumber} is {status}.
                  </p>
                ) : null}

                {status === 'FAILED' && latest?.errorMessage ? (
                  <p
                    role="status"
                    className="mt-2 rounded-md border border-red-200 bg-red-50 px-2 py-1 text-xs text-red-700"
                  >
                    {latest.errorMessage}
                  </p>
                ) : null}

                <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                  <input
                    ref={(el) => {
                      replaceInputRefs.current[doc.id] = el;
                    }}
                    type="file"
                    accept="application/pdf,.pdf"
                    aria-label={`Replace PDF for ${doc.title}`}
                    className="hidden"
                    onChange={(e) => void handleReplaceFileChange(doc.id, e)}
                  />
                  <button
                    type="button"
                    disabled={isBusy || isInFlight}
                    onClick={() => replaceInputRefs.current[doc.id]?.click()}
                    className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    Replace
                  </button>

                  {downloadVersion ? (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void onDownload(doc, downloadVersion)}
                      className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      Download
                    </button>
                  ) : null}

                  {confirmDeleteId === doc.id ? (
                    <div
                      role="group"
                      aria-label={`Confirm delete ${doc.title}`}
                      className="ml-auto flex items-center gap-1.5"
                    >
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleConfirmDelete(doc.id)}
                        className="rounded-md bg-red-600 px-2 py-1 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
                      >
                        {isBusy ? 'Deleting…' : 'Confirm delete'}
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => setConfirmDeleteId(null)}
                        className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => setConfirmDeleteId(doc.id)}
                      className="ml-auto rounded-md border border-red-200 bg-white px-2 py-1 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50"
                    >
                      Delete
                    </button>
                  )}
                </div>
              </article>
            );
          })
        )}
      </div>
    </section>
  );
}
