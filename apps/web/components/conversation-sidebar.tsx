'use client';

import type { ConversationSummaryDto } from '@docuchat/shared';
import { useState, type FormEvent } from 'react';

export interface ConversationSidebarProps {
  conversations: ConversationSummaryDto[];
  selectedConversationId: string | null;
  loadingList: boolean;
  creating: boolean;
  deletingId: string | null;
  error: string | null;
  onCreateConversation: (title?: string) => Promise<void>;
  onSelectConversation: (conversationId: string) => void;
  onDeleteConversation: (conversationId: string) => Promise<void>;
}

function formatConversationDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function ConversationSidebar({
  conversations,
  selectedConversationId,
  loadingList,
  creating,
  deletingId,
  error,
  onCreateConversation,
  onSelectConversation,
  onDeleteConversation,
}: ConversationSidebarProps) {
  const [newTitle, setNewTitle] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  async function handleCreateSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creating) return;
    await onCreateConversation(newTitle);
    setNewTitle('');
  }

  async function handleConfirmDelete(conversationId: string) {
    await onDeleteConversation(conversationId);
    setConfirmDeleteId((current) => (current === conversationId ? null : current));
  }

  return (
    <aside
      id="conversations-section"
      aria-labelledby="conversations-heading"
      className="flex min-w-0 flex-col rounded-2xl border border-slate-200 bg-white p-4 shadow-xs lg:min-h-0"
    >
      <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-3">
        <div>
          <h2 id="conversations-heading" className="text-base font-semibold text-slate-900">
            Conversations
          </h2>
          <p className="text-xs text-slate-500">
            {conversations.length} {conversations.length === 1 ? 'thread' : 'threads'}
          </p>
        </div>
      </div>

      <form onSubmit={handleCreateSubmit} className="mt-3 space-y-2 border-b border-slate-100 pb-3">
        <label htmlFor="new-conversation-title" className="sr-only">
          New conversation title
        </label>
        <input
          id="new-conversation-title"
          type="text"
          maxLength={200}
          value={newTitle}
          disabled={creating}
          onChange={(e) => setNewTitle(e.target.value)}
          placeholder="Optional chat title…"
          className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none disabled:bg-slate-50"
        />
        <button
          type="submit"
          disabled={creating}
          className="min-h-9 w-full rounded-lg border border-blue-600 bg-blue-50 px-3 py-1.5 text-sm font-medium text-blue-700 transition-colors hover:bg-blue-100 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {creating ? 'Creating…' : '+ New conversation'}
        </button>
      </form>

      {error ? (
        <div
          role="alert"
          className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
        >
          {error}
        </div>
      ) : null}

      <div className="mt-3 flex-1 space-y-2 overflow-y-auto pr-0.5">
        {loadingList ? (
          <p className="py-4 text-center text-xs text-slate-500">Loading conversations…</p>
        ) : conversations.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50/50 px-3 py-6 text-center">
            <p className="text-xs font-semibold text-slate-800">No conversations yet</p>
            <p className="mt-1 text-xs leading-5 text-slate-500">
              Create a new conversation above to ask questions about your ready PDFs.
            </p>
          </div>
        ) : (
          <ul className="space-y-2" aria-label="Conversation history list">
            {conversations.map((conv) => {
              const isSelected = conv.id === selectedConversationId;
              const isDeleting = deletingId === conv.id;

              return (
                <li
                  key={conv.id}
                  className={`rounded-xl border p-2.5 transition-colors ${
                    isSelected
                      ? 'border-blue-300 border-l-4 border-l-blue-600 bg-blue-50/60'
                      : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/70'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => onSelectConversation(conv.id)}
                      aria-current={isSelected ? 'true' : undefined}
                      className="min-w-0 flex-1 rounded-md text-left focus:outline-none"
                    >
                      <div className="flex items-center gap-1.5">
                        <p className="truncate text-sm font-medium text-slate-900" title={conv.title}>
                          {conv.title}
                        </p>
                        {isSelected ? (
                          <span className="shrink-0 rounded bg-blue-100 px-1.5 py-0.5 text-[10px] font-semibold text-blue-800">
                            Active
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-0.5 text-xs text-slate-500">
                        {formatConversationDate(conv.updatedAt)}
                        {conv.messageCount !== undefined
                          ? ` · ${conv.messageCount} ${conv.messageCount === 1 ? 'message' : 'messages'}`
                          : ''}
                      </p>
                    </button>

                    {confirmDeleteId !== conv.id ? (
                      <button
                        type="button"
                        disabled={isDeleting}
                        aria-label={`Delete conversation ${conv.title}`}
                        onClick={() => setConfirmDeleteId(conv.id)}
                        className="min-h-8 shrink-0 rounded-md px-2 py-1 text-xs font-medium text-slate-500 transition-colors hover:bg-red-50 hover:text-red-700 disabled:opacity-50"
                      >
                        Delete
                      </button>
                    ) : null}
                  </div>

                  {confirmDeleteId === conv.id ? (
                    <div
                      role="group"
                      aria-label={`Confirm delete conversation ${conv.title}`}
                      className="mt-2 flex flex-wrap items-center justify-between gap-1.5 border-t border-slate-100 pt-2"
                    >
                      <span className="text-[11px] font-medium text-red-700">Delete chat?</span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={isDeleting}
                          onClick={() => void handleConfirmDelete(conv.id)}
                          className="min-h-8 rounded-md bg-red-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
                        >
                          {isDeleting ? 'Deleting…' : 'Confirm'}
                        </button>
                        <button
                          type="button"
                          disabled={isDeleting}
                          onClick={() => setConfirmDeleteId(null)}
                          className="min-h-8 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </aside>
  );
}
