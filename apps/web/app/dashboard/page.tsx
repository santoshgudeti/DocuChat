'use client';

import type {
  ConversationDetailDto,
  ConversationSummaryDto,
  DocumentSummaryDto,
  DocumentVersionDto,
  UserDto,
} from '@docuchat/shared';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChatPanel } from '@/components/chat-panel';
import { ConversationSidebar } from '@/components/conversation-sidebar';
import { DocumentsPanel } from '@/components/documents-panel';
import { UserGuidePanel } from '@/components/user-guide-panel';
import {
  ApiClientError,
  askConversationQuestion,
  createConversation,
  deleteConversation,
  deleteDocument,
  downloadDocumentVersion,
  getConversationDetail,
  getCurrentUser,
  listConversations,
  listDocuments,
  logoutUser,
  replaceDocumentVersion,
  uploadDocument,
} from '@/lib/api';

const POLL_INTERVAL_MS = 2500;
const MAX_POLL_CYCLES = 40;

function isDocumentInFlight(doc: DocumentSummaryDto): boolean {
  const latestStatus = doc.latestVersion?.processingStatus ?? doc.activeVersion?.processingStatus;
  return latestStatus === 'PENDING' || latestStatus === 'PROCESSING';
}

export default function DashboardPage() {
  const router = useRouter();
  const mountedRef = useRef(true);
  const selectedConversationIdRef = useRef<string | null>(null);
  const conversationLoadSeqRef = useRef(0);
  const pollCyclesRef = useRef(0);

  const [user, setUser] = useState<UserDto | null>(null);
  const [activeTab, setActiveTab] = useState<'workspace' | 'guide'>('workspace');
  const [loadingSession, setLoadingSession] = useState(true);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);

  const [documents, setDocuments] = useState<DocumentSummaryDto[]>([]);
  const [selectedDocumentIds, setSelectedDocumentIds] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [docActionError, setDocActionError] = useState<string | null>(null);
  const [busyDocumentId, setBusyDocumentId] = useState<string | null>(null);

  const [conversations, setConversations] = useState<ConversationSummaryDto[]>([]);
  const [selectedConversationId, setSelectedConversationId] = useState<string | null>(null);
  const [conversationCache, setConversationCache] = useState<Record<string, ConversationDetailDto>>(
    {},
  );
  const [loadingConversations, setLoadingConversations] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [creatingConversation, setCreatingConversation] = useState(false);
  const [deletingConversationId, setDeletingConversationId] = useState<string | null>(null);
  const [conversationError, setConversationError] = useState<string | null>(null);

  const [sendingMessage, setSendingMessage] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [insufficientEvidenceIds, setInsufficientEvidenceIds] = useState<Set<string>>(
    () => new Set(),
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleAuthOrMessage = useCallback(
    (err: unknown, fallbackMessage: string): string | null => {
      if (err instanceof ApiClientError && err.status === 401) {
        router.replace('/login');
        return null;
      }
      if (err instanceof ApiClientError) {
        return err.message;
      }
      return fallbackMessage;
    },
    [router],
  );

  const loadConversationDetail = useCallback(
    async (conversationId: string) => {
      const requestSeq = ++conversationLoadSeqRef.current;
      setLoadingDetail(true);
      setChatError(null);

      try {
        const detail = await getConversationDetail(conversationId);
        if (
          !mountedRef.current ||
          requestSeq !== conversationLoadSeqRef.current ||
          selectedConversationIdRef.current !== conversationId
        ) {
          return;
        }
        setConversationCache((prev) => ({ ...prev, [conversationId]: detail }));
      } catch (err) {
        if (
          !mountedRef.current ||
          requestSeq !== conversationLoadSeqRef.current ||
          selectedConversationIdRef.current !== conversationId
        ) {
          return;
        }
        const msg = handleAuthOrMessage(err, 'Failed to load conversation history.');
        if (msg) setChatError(msg);
      } finally {
        if (mountedRef.current && requestSeq === conversationLoadSeqRef.current) {
          setLoadingDetail(false);
        }
      }
    },
    [handleAuthOrMessage],
  );

  const handleSelectConversation = useCallback(
    (conversationId: string) => {
      selectedConversationIdRef.current = conversationId;
      setSelectedConversationId(conversationId);
      setChatError(null);
      void loadConversationDetail(conversationId);
    },
    [loadConversationDetail],
  );

  useEffect(() => {
    let active = true;

    async function bootstrapWorkspace() {
      try {
        const currentUser = await getCurrentUser();
        if (!active) return;

        if (!currentUser) {
          router.replace('/login');
          return;
        }

        setLoadingConversations(true);
        const [docs, convs] = await Promise.all([listDocuments(), listConversations()]);
        if (!active) return;

        setUser(currentUser);
        setDocuments(docs);
        setConversations(convs);
        setLoadingConversations(false);

        if (convs[0]) {
          selectedConversationIdRef.current = convs[0].id;
          setSelectedConversationId(convs[0].id);
          void loadConversationDetail(convs[0].id);
        }
      } catch (err) {
        if (!active) return;
        const msg = handleAuthOrMessage(err, 'Unable to load your workspace.');
        if (msg) setSessionError(msg);
      } finally {
        if (active) {
          setLoadingSession(false);
          setLoadingConversations(false);
        }
      }
    }

    void bootstrapWorkspace();
    return () => {
      active = false;
    };
  }, [handleAuthOrMessage, loadConversationDetail, router]);

  const hasPendingDocs = useMemo(() => documents.some(isDocumentInFlight), [documents]);
  const [pollingActive, setPollingActive] = useState(false);

  useEffect(() => {
    if (!hasPendingDocs) {
      pollCyclesRef.current = 0;
      setPollingActive(false);
      return;
    }

    setPollingActive(true);
    let cancelled = false;

    const interval = setInterval(() => {
      if (cancelled) return;
      if (pollCyclesRef.current >= MAX_POLL_CYCLES) {
        clearInterval(interval);
        setPollingActive(false);
        return;
      }
      pollCyclesRef.current += 1;

      void listDocuments()
        .then((freshDocs) => {
          if (!mountedRef.current || cancelled) return;
          setDocuments(freshDocs);
        })
        .catch((err) => {
          if (!mountedRef.current || cancelled) return;
          if (err instanceof ApiClientError && err.status === 401) {
            router.replace('/login');
          }
        });
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [hasPendingDocs, router]);

  async function handleLogout() {
    setLoggingOut(true);
    try {
      await logoutUser();
      router.push('/login');
    } catch {
      setSessionError('Failed to sign out. Please try again.');
      setLoggingOut(false);
    }
  }

  async function handleUpload(file: File, title?: string): Promise<boolean> {
    setUploading(true);
    setUploadError(null);
    setDocActionError(null);
    try {
      await uploadDocument(file, title);
      const freshDocs = await listDocuments();
      if (!mountedRef.current) return false;
      pollCyclesRef.current = 0;
      setDocuments(freshDocs);
      return true;
    } catch (err) {
      if (!mountedRef.current) return false;
      const msg = handleAuthOrMessage(err, 'Failed to upload PDF document.');
      if (msg) setUploadError(msg);
      return false;
    } finally {
      if (mountedRef.current) {
        setUploading(false);
      }
    }
  }

  async function handleReplace(documentId: string, file: File): Promise<void> {
    setBusyDocumentId(documentId);
    setDocActionError(null);
    try {
      await replaceDocumentVersion(documentId, file);
      const freshDocs = await listDocuments();
      if (!mountedRef.current) return;
      pollCyclesRef.current = 0;
      setDocuments(freshDocs);
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = handleAuthOrMessage(err, 'Failed to upload replacement version.');
      if (msg) setDocActionError(msg);
    } finally {
      if (mountedRef.current) {
        setBusyDocumentId(null);
      }
    }
  }

  async function handleDownload(
    doc: DocumentSummaryDto,
    version: DocumentVersionDto,
  ): Promise<void> {
    setBusyDocumentId(doc.id);
    setDocActionError(null);
    try {
      await downloadDocumentVersion(doc.id, version.id, version.originalFilename);
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = handleAuthOrMessage(err, 'Failed to download PDF file.');
      if (msg) setDocActionError(msg);
    } finally {
      if (mountedRef.current) {
        setBusyDocumentId(null);
      }
    }
  }

  async function handleDeleteDocument(documentId: string): Promise<void> {
    setBusyDocumentId(documentId);
    setDocActionError(null);
    try {
      await deleteDocument(documentId);
      if (!mountedRef.current) return;
      setDocuments((prev) => prev.filter((doc) => doc.id !== documentId));
      setSelectedDocumentIds((prev) => prev.filter((id) => id !== documentId));
      if (selectedConversationIdRef.current) {
        void loadConversationDetail(selectedConversationIdRef.current);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = handleAuthOrMessage(err, 'Failed to delete document.');
      if (msg) setDocActionError(msg);
      void listDocuments()
        .then((freshDocs) => {
          if (mountedRef.current) setDocuments(freshDocs);
        })
        .catch(() => undefined);
    } finally {
      if (mountedRef.current) {
        setBusyDocumentId(null);
      }
    }
  }

  function handleToggleDocumentScope(documentId: string) {
    setSelectedDocumentIds((prev) =>
      prev.includes(documentId) ? prev.filter((id) => id !== documentId) : [...prev, documentId],
    );
  }

  async function handleCreateConversation(title?: string): Promise<void> {
    setCreatingConversation(true);
    setConversationError(null);
    try {
      const created = await createConversation(title);
      if (!mountedRef.current) return;
      setConversations((prev) => [created, ...prev]);
      const initialDetail: ConversationDetailDto = { ...created, messages: [] };
      setConversationCache((prev) => ({ ...prev, [created.id]: initialDetail }));
      selectedConversationIdRef.current = created.id;
      setSelectedConversationId(created.id);
      setChatError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = handleAuthOrMessage(err, 'Failed to create conversation.');
      if (msg) setConversationError(msg);
    } finally {
      if (mountedRef.current) {
        setCreatingConversation(false);
      }
    }
  }

  async function handleDeleteConversation(conversationId: string): Promise<void> {
    setDeletingConversationId(conversationId);
    setConversationError(null);
    try {
      await deleteConversation(conversationId);
      if (!mountedRef.current) return;

      const remaining = conversations.filter((c) => c.id !== conversationId);
      setConversations(remaining);
      setConversationCache((prev) => {
        const copy = { ...prev };
        delete copy[conversationId];
        return copy;
      });

      if (selectedConversationIdRef.current === conversationId) {
        const nextId = remaining[0]?.id ?? null;
        selectedConversationIdRef.current = nextId;
        setSelectedConversationId(nextId);
        if (nextId) {
          void loadConversationDetail(nextId);
        }
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = handleAuthOrMessage(err, 'Failed to delete conversation.');
      if (msg) setConversationError(msg);
    } finally {
      if (mountedRef.current) {
        setDeletingConversationId(null);
      }
    }
  }

  async function handleSendMessage(content: string): Promise<boolean> {
    const targetConversationId = selectedConversationIdRef.current;
    if (!targetConversationId || sendingMessage) {
      return false;
    }

    setSendingMessage(true);
    setChatError(null);

    try {
      const result = await askConversationQuestion(targetConversationId, {
        content,
        ...(selectedDocumentIds.length > 0 ? { documentIds: selectedDocumentIds } : {}),
      });
      if (!mountedRef.current) return false;

      if (result.insufficientEvidence) {
        setInsufficientEvidenceIds((prev) => {
          const next = new Set(prev);
          next.add(result.assistantMessage.id);
          return next;
        });
      }

      setConversationCache((prev) => {
        const existing = prev[targetConversationId];
        if (!existing) {
          void loadConversationDetail(targetConversationId);
          return prev;
        }
        return {
          ...prev,
          [targetConversationId]: {
            ...existing,
            updatedAt: result.assistantMessage.createdAt,
            messages: [...existing.messages, result.userMessage, result.assistantMessage],
          },
        };
      });

      setConversations((prev) =>
        prev
          .map((c) =>
            c.id === targetConversationId
              ? {
                  ...c,
                  updatedAt: result.assistantMessage.createdAt,
                  messageCount: (c.messageCount ?? 0) + 2,
                }
              : c,
          )
          .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
      );

      return true;
    } catch (err) {
      if (!mountedRef.current) return false;
      const msg = handleAuthOrMessage(err, 'Failed to send question. Please try again.');
      if (msg && selectedConversationIdRef.current === targetConversationId) {
        setChatError(msg);
      }
      return false;
    } finally {
      if (mountedRef.current) {
        setSendingMessage(false);
      }
    }
  }

  const readyDocumentCount = useMemo(
    () => documents.filter((d) => d.activeVersion?.processingStatus === 'READY').length,
    [documents],
  );

  const scopedDocuments = useMemo(() => {
    if (selectedDocumentIds.length === 0) return [];
    const selectedSet = new Set(selectedDocumentIds);
    return documents
      .filter((d) => selectedSet.has(d.id))
      .map((d) => ({ id: d.id, title: d.title }));
  }, [documents, selectedDocumentIds]);

  const activeConversation = selectedConversationId
    ? conversationCache[selectedConversationId] ?? null
    : null;

  if (loadingSession) {
    return (
      <main className="mx-auto flex min-h-screen max-w-6xl items-center justify-center px-6">
        <p className="text-sm text-slate-600">Verifying session...</p>
      </main>
    );
  }

  if (!user && sessionError) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-6">
        <div
          role="alert"
          className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700"
        >
          {sessionError}
        </div>
      </main>
    );
  }

  if (!user) {
    return null;
  }

  return (
    <div className="min-h-screen overflow-x-hidden bg-slate-50">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3.5 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-600 text-sm font-bold text-white">
              D
            </span>
            <div className="min-w-0">
              <h1 className="truncate text-lg font-semibold tracking-tight text-slate-900 sm:text-xl">
                DocuChat Workspace
              </h1>
              <p className="truncate text-xs text-slate-600">
                Signed in as <span className="font-medium text-slate-900">{user.email}</span>
                {user.name ? ` (${user.name})` : ''}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 sm:gap-3">
            <div
              role="tablist"
              aria-label="Primary application views"
              className="inline-flex rounded-xl border border-slate-200 bg-slate-100/80 p-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'workspace'}
                onClick={() => setActiveTab('workspace')}
                className={`min-h-8 rounded-lg px-3 py-1 text-xs font-medium transition-colors sm:text-sm ${
                  activeTab === 'workspace'
                    ? 'bg-white text-slate-900 shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Workspace
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'guide'}
                onClick={() => setActiveTab('guide')}
                className={`min-h-8 rounded-lg px-3 py-1 text-xs font-medium transition-colors sm:text-sm ${
                  activeTab === 'guide'
                    ? 'bg-white text-slate-900 shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Help &amp; User Guide
              </button>
            </div>

            <button
              type="button"
              onClick={handleLogout}
              disabled={loggingOut}
              className="min-h-9 rounded-lg border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-60 sm:text-sm"
            >
              {loggingOut ? 'Signing out...' : 'Sign out'}
            </button>
          </div>
        </div>

        {activeTab === 'workspace' ? (
          <nav
            aria-label="Workspace sections"
            className="border-t border-slate-100 bg-slate-50/70 px-4 py-2 lg:hidden"
          >
            <div className="flex flex-wrap items-center gap-2">
              <a
                href="#documents-section"
                className="inline-flex min-h-8 items-center rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Docs ({documents.length})
              </a>
              <a
                href="#conversations-section"
                className="inline-flex min-h-8 items-center rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Chats ({conversations.length})
              </a>
              <a
                href="#chat-section"
                className="inline-flex min-h-8 items-center rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                Q&amp;A
              </a>
            </div>
          </nav>
        ) : null}
      </header>

      <main className="mx-auto max-w-7xl px-4 py-5 sm:px-6">
        {sessionError ? (
          <div
            role="alert"
            className="mb-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
          >
            {sessionError}
          </div>
        ) : null}

        {activeTab === 'guide' ? (
          <UserGuidePanel onBackToWorkspace={() => setActiveTab('workspace')} />
        ) : (
          <div className="grid grid-cols-1 gap-5 lg:h-[calc(100vh-8.5rem)] lg:grid-cols-[340px_270px_minmax(0,1fr)]">
            <DocumentsPanel
              documents={documents}
              selectedDocumentIds={selectedDocumentIds}
              uploading={uploading}
              polling={pollingActive}
              uploadError={uploadError}
              actionError={docActionError}
              busyDocumentId={busyDocumentId}
              onUpload={handleUpload}
              onReplace={handleReplace}
              onDownload={handleDownload}
              onDelete={handleDeleteDocument}
              onToggleDocumentScope={handleToggleDocumentScope}
              onClearDocumentScope={() => setSelectedDocumentIds([])}
            />

            <ConversationSidebar
              conversations={conversations}
              selectedConversationId={selectedConversationId}
              loadingList={loadingConversations}
              creating={creatingConversation}
              deletingId={deletingConversationId}
              error={conversationError}
              onCreateConversation={handleCreateConversation}
              onSelectConversation={handleSelectConversation}
              onDeleteConversation={handleDeleteConversation}
            />

            <ChatPanel
              conversation={activeConversation}
              selectedConversationId={selectedConversationId}
              loadingConversation={loadingDetail}
              sending={sendingMessage}
              creatingConversation={creatingConversation}
              error={chatError}
              readyDocumentCount={readyDocumentCount}
              selectedDocumentIds={selectedDocumentIds}
              scopedDocuments={scopedDocuments}
              insufficientEvidenceMessageIds={insufficientEvidenceIds}
              onSendMessage={handleSendMessage}
              onCreateConversation={() => handleCreateConversation()}
              onClearDocumentScope={() => setSelectedDocumentIds([])}
              onOpenHelp={() => setActiveTab('guide')}
            />
          </div>
        )}
      </main>
    </div>
  );
}
