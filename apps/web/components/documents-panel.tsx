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

const STATUS_META: Record<
  ProcessingStatus,
  { badgeClass: string; symbol: string; hint: string }
> = {
  PENDING: {
    badgeClass: 'border-amber-200 bg-amber-50 text-amber-800',
    symbol: '○',
    hint: 'Queued for text extraction',
  },
  PROCESSING: {
    badgeClass: 'border-blue-200 bg-blue-50 text-blue-800',
    symbol: '◐',
    hint: 'Extracting & indexing passages',
  },
  READY: {
    badgeClass: 'border-emerald-200 bg-emerald-50 text-emerald-800',
    symbol: '✓',
    hint: 'Indexed & searchable',
  },
  FAILED: {
    badgeClass: 'border-red-200 bg-red-50 text-red-800',
    symbol: '!',
    hint: 'Processing failed',
  },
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

  const readyDocsCount = documents.filter(
    (doc) => doc.activeVersion?.processingStatus === 'READY',
  ).length;
  const isAllReadyScope = selectedDocumentIds.length === 0;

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
      className="flex min-w-0 flex-col rounded-2xl border border-slate-200 bg-white p-4 shadow-xs lg:min-h-0"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
        <div>
          <h2 id="documents-heading" className="text-base font-semibold text-slate-900">
            Documents
          </h2>
          <p className="text-xs text-slate-500">
            {documents.length} {documents.length === 1 ? 'PDF' : 'PDFs'} · {readyDocsCount} READY
          </p>
        </div>

        {polling ? (
          <span
            role="status"
            className="inline-flex items-center gap-1.5 rounded-full border border-blue-200 bg-blue-50 px-2.5 py-0.5 text-xs font-medium text-blue-700"
          >
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-blue-600" aria-hidden="true" />
            Syncing status…
          </span>
        ) : null}
      </div>

      <form onSubmit={handleUploadSubmit} className="mt-3 space-y-2.5 border-b border-slate-100 pb-4">
        <div>
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="pdf-upload-input" className="block text-xs font-medium text-slate-700">
              Upload PDF
            </label>
            <span className="text-[11px] text-slate-500">PDF only · max 25 MB</span>
          </div>
          <input
            ref={uploadInputRef}
            id="pdf-upload-input"
            type="file"
            accept="application/pdf,.pdf"
            disabled={uploading}
            onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
            className="mt-1.5 block w-full cursor-pointer rounded-lg border border-slate-200 bg-slate-50/60 p-1 text-xs text-slate-700 file:mr-2.5 file:cursor-pointer file:rounded-md file:border file:border-slate-300 file:bg-white file:px-2.5 file:py-1.5 file:text-xs file:font-medium file:text-slate-700 hover:file:bg-slate-50 disabled:opacity-60"
          />
          {selectedFile ? (
            <p className="mt-1 truncate text-[11px] text-slate-600" title={selectedFile.name}>
              Selected: <span className="font-medium">{selectedFile.name}</span> (
              {formatFileSize(selectedFile.size)})
            </p>
          ) : null}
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
            className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none disabled:bg-slate-50"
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
          className="w-full rounded-lg bg-blue-600 px-3 py-2 text-sm font-medium text-white shadow-2xs transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {uploading ? 'Uploading PDF…' : 'Upload PDF'}
        </button>
      </form>

      <section
        aria-labelledby="ai-search-scope-heading"
        className="mt-3 rounded-xl border border-slate-200 bg-slate-50/80 p-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3
            id="ai-search-scope-heading"
            className="text-xs font-semibold tracking-wide text-slate-800 uppercase"
          >
            AI search scope
          </h3>
          <span
            className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${
              isAllReadyScope
                ? 'border-slate-300 bg-white text-slate-700'
                : 'border-blue-200 bg-blue-50 text-blue-700'
            }`}
          >
            {isAllReadyScope
              ? `All READY (${readyDocsCount})`
              : `${selectedDocumentIds.length} selected`}
          </span>
        </div>

        <p className="mt-1 text-[11px] leading-4 text-slate-600">
          Select documents below to restrict what the AI searches on your next question.
        </p>

        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            aria-pressed={isAllReadyScope}
            onClick={onClearDocumentScope}
            className={`min-h-8 flex-1 rounded-lg border px-2.5 py-1.5 text-left text-xs font-medium transition-colors ${
              isAllReadyScope
                ? 'border-blue-600 bg-blue-50 text-blue-800'
                : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100'
            }`}
          >
            All ready documents ({readyDocsCount})
          </button>

          {!isAllReadyScope ? (
            <button
              type="button"
              onClick={onClearDocumentScope}
              className="min-h-8 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
            >
              Clear filter ({selectedDocumentIds.length})
            </button>
          ) : null}
        </div>
      </section>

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
          <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/50 px-4 py-6 text-center">
            <p className="text-xs font-semibold text-slate-800">No PDFs uploaded yet</p>
            <p className="mt-1 text-xs leading-5 text-slate-500">
              Choose a text-based PDF above to index it privately for grounded Q&amp;A.
            </p>
          </div>
        ) : (
          documents.map((doc) => {
            const latest = doc.latestVersion ?? doc.activeVersion ?? null;
            const status: ProcessingStatus = latest?.processingStatus ?? 'PENDING';
            const statusMeta = STATUS_META[status];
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
                className={`rounded-xl border p-3 text-sm transition-colors ${
                  isScoped
                    ? 'border-blue-300 bg-blue-50/50'
                    : 'border-slate-200 bg-white hover:border-slate-300'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-start gap-2">
                      <input
                        id={`scope-${doc.id}`}
                        type="checkbox"
                        checked={isScoped}
                        disabled={!isReadyForChat}
                        onChange={() => onToggleDocumentScope(doc.id)}
                        aria-label={`Include ${doc.title} in AI search scope`}
                        className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded border-slate-300 text-blue-600 focus:ring-blue-600 disabled:cursor-not-allowed disabled:opacity-40"
                      />
                      <div className="min-w-0 flex-1">
                        <label
                          htmlFor={`scope-${doc.id}`}
                          className="block cursor-pointer truncate font-medium text-slate-900"
                          title={doc.title}
                        >
                          {doc.title}
                        </label>
                        <p className="mt-0.5 truncate text-xs text-slate-500" title={doc.originalFilename}>
                          {doc.originalFilename} · {formatFileSize(latest?.fileSize ?? doc.fileSize)}
                          {latest?.pageCount ? ` · ${latest.pageCount} pages` : ''}
                          {latest ? ` · v${latest.versionNumber}` : ''}
                        </p>
                      </div>
                    </div>
                  </div>

                  <span
                    title={statusMeta.hint}
                    className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${statusMeta.badgeClass}`}
                  >
                    <span aria-hidden="true">{statusMeta.symbol}</span>
                    <span>{status}</span>
                  </span>
                </div>

                <div className="mt-2 flex flex-wrap items-center justify-between gap-1.5 pl-6 text-[11px]">
                  <span className="text-slate-500">{statusMeta.hint}</span>
                  {isReadyForChat ? (
                    <span
                      className={`font-medium ${
                        isScoped ? 'text-blue-700' : 'text-slate-500'
                      }`}
                    >
                      {isScoped
                        ? 'Selected for AI search'
                        : isAllReadyScope
                          ? 'Included via All ready'
                          : 'Excluded from current filter'}
                    </span>
                  ) : null}
                </div>

                {showingReplacementNote ? (
                  <p className="mt-2 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-700">
                    Active v{doc.activeVersion!.versionNumber} remains searchable while v
                    {doc.latestVersion!.versionNumber} is {status}.
                  </p>
                ) : null}

                {status === 'FAILED' && latest?.errorMessage ? (
                  <p
                    role="status"
                    className="mt-2 rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs text-red-700"
                  >
                    {latest.errorMessage}
                  </p>
                ) : null}

                <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-2.5">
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
                    className="min-h-8 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    Replace
                  </button>

                  {downloadVersion ? (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void onDownload(doc, downloadVersion)}
                      className="min-h-8 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      Download
                    </button>
                  ) : null}

                  {confirmDeleteId === doc.id ? (
                    <div
                      role="group"
                      aria-label={`Confirm delete ${doc.title}`}
                      className="ml-auto flex flex-wrap items-center gap-1.5"
                    >
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleConfirmDelete(doc.id)}
                        className="min-h-8 rounded-lg bg-red-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
                      >
                        {isBusy ? 'Deleting…' : 'Confirm delete'}
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => setConfirmDeleteId(null)}
                        className="min-h-8 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => setConfirmDeleteId(doc.id)}
                      className="ml-auto min-h-8 rounded-lg border border-red-200 bg-white px-2.5 py-1 text-xs font-medium text-red-700 transition-colors hover:bg-red-50 disabled:opacity-50"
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
