'use client';

import type { DocumentSummaryDto, UserDto } from '@docuchat/shared';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { ApiClientError, getCurrentUser, listDocuments, logoutUser } from '@/lib/api';

export default function DashboardPage() {
  const router = useRouter();
  const [user, setUser] = useState<UserDto | null>(null);
  const [documents, setDocuments] = useState<DocumentSummaryDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);

  useEffect(() => {
    let active = true;

    async function loadSession() {
      try {
        const currentUser = await getCurrentUser();
        if (!active) return;

        if (!currentUser) {
          router.replace('/login');
          return;
        }

        const docs = await listDocuments();
        if (!active) return;

        setUser(currentUser);
        setDocuments(docs);
      } catch (err) {
        if (!active) return;
        if (err instanceof ApiClientError && err.status === 401) {
          router.replace('/login');
          return;
        }
        setError('Unable to verify your session with the API server.');
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    }

    void loadSession();
    return () => {
      active = false;
    };
  }, [router]);

  async function handleLogout() {
    setLoggingOut(true);
    setError(null);
    try {
      await logoutUser();
      router.push('/login');
    } catch {
      setError('Failed to log out. Please try again.');
      setLoggingOut(false);
    }
  }

  if (loading) {
    return (
      <main className="mx-auto flex min-h-screen max-w-4xl items-center justify-center px-6">
        <p className="text-sm text-slate-600">Verifying session...</p>
      </main>
    );
  }

  if (!user && error) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-6">
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
          {error}
        </div>
      </main>
    );
  }

  if (!user) {
    return null;
  }

  return (
    <main className="mx-auto min-h-screen max-w-4xl px-6 py-10">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-6">
        <div>
          <h1 className="text-2xl font-semibold text-slate-900">DocuChat Workspace</h1>
          <p className="mt-1 text-sm text-slate-600">
            Signed in as <span className="font-medium text-slate-900">{user.email}</span>
            {user.name ? ` (${user.name})` : ''}
          </p>
        </div>

        <button
          type="button"
          onClick={handleLogout}
          disabled={loggingOut}
          className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
        >
          {loggingOut ? 'Signing out...' : 'Sign out'}
        </button>
      </header>

      {error ? (
        <div role="alert" className="mt-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </div>
      ) : null}

      <section className="mt-8 grid gap-6 sm:grid-cols-2">
        <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
          <h2 className="text-base font-medium text-slate-900">Your Private Documents</h2>
          <p className="mt-2 text-sm text-slate-600">
            Scoped strictly to your account ({documents.length} documents).
          </p>
          <p className="mt-4 text-xs text-slate-500">
            PDF upload, versioning, and ingestion will be enabled in Phase 3.
          </p>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
          <h2 className="text-base font-medium text-slate-900">Document Q&amp;A Chat</h2>
          <p className="mt-2 text-sm text-slate-600">
            Grounded answers with source citations will connect to your active document versions.
          </p>
          <p className="mt-4 text-xs text-slate-500">
            RAG retrieval and Gemini chat generation will be enabled in later phases.
          </p>
        </div>
      </section>
    </main>
  );
}
