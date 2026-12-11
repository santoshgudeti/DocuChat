'use client';

import type { ConversationDetailDto, MessageDto } from '@docuchat/shared';
import { useState, type FormEvent, type KeyboardEvent } from 'react';

export interface ChatPanelProps {
  conversation: ConversationDetailDto | null;
  selectedConversationId: string | null;
  loadingConversation: boolean;
  sending: boolean;
  creatingConversation: boolean;
  error: string | null;
  readyDocumentCount: number;
  selectedDocumentIds: string[];
  insufficientEvidenceMessageIds: ReadonlySet<string>;
  onSendMessage: (content: string) => Promise<boolean>;
  onCreateConversation: () => Promise<void>;
}

const KNOWN_ABSTENTION_TEXT =
  'I could not find enough supporting information in your uploaded documents to answer that question.';

function formatPageRange(pageStart: number, pageEnd: number): string {
  return pageStart === pageEnd ? `Page ${pageStart}` : `Pages ${pageStart}–${pageEnd}`;
}

function isInsufficientEvidenceMessage(
  msg: MessageDto,
  flaggedIds: ReadonlySet<string>,
): boolean {
  if (msg.role !== 'ASSISTANT') return false;
  if (flaggedIds.has(msg.id)) return true;
  if (msg.sources.length === 0 && !msg.hasDeletedSources && msg.content.trim() === KNOWN_ABSTENTION_TEXT) {
    return true;
  }
  return false;
}

export function ChatPanel({
  conversation,
  selectedConversationId,
  loadingConversation,
  sending,
  creatingConversation,
  error,
  readyDocumentCount,
  selectedDocumentIds,
  insufficientEvidenceMessageIds,
  onSendMessage,
  onCreateConversation,
}: ChatPanelProps) {
  const [draft, setDraft] = useState('');

  async function submitQuestion() {
    const trimmed = draft.trim();
    if (!trimmed || sending || !selectedConversationId) {
      return;
    }

    const ok = await onSendMessage(trimmed);
    if (ok) {
      setDraft('');
    }
  }

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submitQuestion();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void submitQuestion();
    }
  }

  const scopeLabel =
    selectedDocumentIds.length > 0
      ? `Scoped to ${selectedDocumentIds.length} selected ${selectedDocumentIds.length === 1 ? 'document' : 'documents'}`
      : readyDocumentCount > 0
        ? `Searching all ${readyDocumentCount} READY ${readyDocumentCount === 1 ? 'document' : 'documents'}`
        : 'No READY documents uploaded yet';

  return (
    <section
      id="chat-section"
      aria-labelledby="chat-heading"
      className="flex min-h-[28rem] min-w-0 flex-col rounded-2xl border border-slate-200 bg-white shadow-sm"
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-5 py-3.5">
        <div className="min-w-0">
          <h2 id="chat-heading" className="truncate text-base font-semibold text-slate-900">
            {conversation ? conversation.title : 'Document Q&A'}
          </h2>
          <p className="text-xs text-slate-500">{scopeLabel}</p>
        </div>
      </header>

      <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4" role="log" aria-live="polite">
        {!selectedConversationId ? (
          <div className="flex h-full min-h-[16rem] flex-col items-center justify-center rounded-xl border border-dashed border-slate-200 px-6 py-10 text-center">
            <h3 className="text-sm font-semibold text-slate-900">Select or start a conversation</h3>
            <p className="mt-1.5 max-w-md text-xs leading-5 text-slate-600">
              Ask questions about your private PDFs. Every answer is grounded strictly in retrieved
              active document passages with backend-verified citations.
            </p>
            <button
              type="button"
              disabled={creatingConversation}
              onClick={() => void onCreateConversation()}
              className="mt-4 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60"
            >
              {creatingConversation ? 'Starting chat…' : 'Start a conversation'}
            </button>
          </div>
        ) : loadingConversation && !conversation ? (
          <div className="flex min-h-[16rem] items-center justify-center">
            <p className="text-sm text-slate-500">Loading conversation history…</p>
          </div>
        ) : conversation && conversation.messages.length === 0 ? (
          <div className="flex min-h-[16rem] flex-col items-center justify-center rounded-xl border border-dashed border-slate-200 px-6 py-10 text-center">
            <p className="text-sm font-medium text-slate-800">Ready for your first question</p>
            <p className="mt-1 max-w-md text-xs text-slate-500">
              {readyDocumentCount > 0
                ? 'Ask a specific question below to search your ready documents and inspect source citations.'
                : 'Upload a PDF and wait until its status shows READY, or ask a question to verify insufficient-evidence handling.'}
            </p>
          </div>
        ) : (
          conversation?.messages.map((msg) => {
            const isUser = msg.role === 'USER';
            const abstained = isInsufficientEvidenceMessage(msg, insufficientEvidenceMessageIds);

            return (
              <div
                key={msg.id}
                className={`flex flex-col ${isUser ? 'items-end' : 'items-start'}`}
              >
                <div
                  className={`max-w-[92%] rounded-2xl px-4 py-3 text-sm leading-relaxed sm:max-w-[85%] ${
                    isUser
                      ? 'bg-blue-600 text-white'
                      : 'border border-slate-200 bg-slate-50 text-slate-900'
                  }`}
                >
                  <div className="mb-1 flex items-center gap-2 text-[11px] font-medium opacity-75">
                    <span>{isUser ? 'You' : 'DocuChat Assistant'}</span>
                  </div>
                  <p className="whitespace-pre-wrap break-words">{msg.content}</p>

                  {abstained ? (
                    <div className="mt-2.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-900">
                      Insufficient document evidence — answer abstained rather than guessing.
                    </div>
                  ) : null}

                  {msg.hasDeletedSources ? (
                    <div className="mt-2.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-700">
                      One or more source documents cited by this answer were deleted afterward.
                    </div>
                  ) : null}

                  {!isUser && msg.sources.length > 0 ? (
                    <div className="mt-3 space-y-2 border-t border-slate-200 pt-2.5">
                      <p className="text-xs font-semibold text-slate-700">
                        Verified Sources ({msg.sources.length})
                      </p>
                      <ul className="space-y-2" aria-label="Message source citations">
                        {msg.sources.map((src) => (
                          <li
                            key={src.id}
                            className="rounded-xl border border-slate-200 bg-white p-2.5 text-xs text-slate-700"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <span className="font-semibold text-slate-900">
                                [{src.rank}] {src.documentTitle}
                              </span>
                              <div className="flex items-center gap-1.5">
                                <span className="rounded bg-slate-100 px-1.5 py-0.5 font-medium text-slate-700">
                                  {formatPageRange(src.pageStart, src.pageEnd)}
                                </span>
                                {src.similarityScore !== null ? (
                                  <span className="rounded bg-blue-50 px-1.5 py-0.5 font-medium text-blue-700">
                                    {Math.round(src.similarityScore * 100)}% match
                                  </span>
                                ) : null}
                              </div>
                            </div>
                            <blockquote className="mt-1.5 border-l-2 border-slate-300 pl-2 text-slate-600">
                              {src.quoteSnippet}
                            </blockquote>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </div>
              </div>
            );
          })
        )}

        {sending ? (
          <div className="flex items-start">
            <div
              role="status"
              className="rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs font-medium text-slate-600"
            >
              Searching documents and generating grounded answer…
            </div>
          </div>
        ) : null}
      </div>

      <footer className="border-t border-slate-100 px-5 py-3.5">
        {error ? (
          <div
            role="alert"
            className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
          >
            {error}
          </div>
        ) : null}

        <form onSubmit={handleFormSubmit} className="space-y-2">
          <label htmlFor="chat-question-input" className="block text-xs font-medium text-slate-700">
            Ask a question about your documents
          </label>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <textarea
              id="chat-question-input"
              rows={2}
              maxLength={4000}
              value={draft}
              disabled={!selectedConversationId || sending}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={
                selectedConversationId
                  ? 'Ask about metrics, clauses, or details in your PDFs…'
                  : 'Select or start a conversation first…'
              }
              className="min-h-[2.75rem] w-full flex-1 resize-y rounded-xl border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none disabled:bg-slate-50"
            />
            <button
              type="submit"
              disabled={!selectedConversationId || sending || !draft.trim()}
              className="shrink-0 rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {sending ? 'Sending…' : 'Send'}
            </button>
          </div>
        </form>
      </footer>
    </section>
  );
}
