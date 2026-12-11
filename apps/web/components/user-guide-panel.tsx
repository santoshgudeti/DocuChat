'use client';

export interface UserGuidePanelProps {
  onBackToWorkspace: () => void;
}

const GUIDE_SECTIONS = [
  { id: 'guide-intro', title: '1. Introduction to DocuChat' },
  { id: 'guide-getting-started', title: '2. Getting started (Quick-start)' },
  { id: 'guide-account', title: '3. Account & sign in' },
  { id: 'guide-upload', title: '4. Uploading PDF documents' },
  { id: 'guide-statuses', title: '5. Document statuses' },
  { id: 'guide-conversations', title: '6. Creating & switching chats' },
  { id: 'guide-scope', title: '7. AI search scope' },
  { id: 'guide-questions', title: '8. Asking effective questions' },
  { id: 'guide-citations', title: '9. Answers & verified citations' },
  { id: 'guide-abstention', title: '10. Insufficient-evidence replies' },
  { id: 'guide-manage', title: '11. Download, replace & delete' },
  { id: 'guide-deleted-sources', title: '12. Citations after deletion' },
  { id: 'guide-privacy', title: '13. Privacy & data isolation' },
  { id: 'guide-troubleshooting', title: '14. Troubleshooting common errors' },
] as const;

export function UserGuidePanel({ onBackToWorkspace }: UserGuidePanelProps) {
  return (
    <section
      id="user-guide-section"
      aria-labelledby="user-guide-heading"
      className="mx-auto max-w-6xl space-y-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
        <div>
          <span className="inline-flex items-center rounded-full border border-blue-200 bg-blue-50 px-2.5 py-0.5 text-xs font-medium text-blue-700">
            Documentation
          </span>
          <h2 id="user-guide-heading" className="mt-2 text-xl font-semibold text-slate-900">
            DocuChat Help &amp; User Guide
          </h2>
          <p className="mt-1 text-sm text-slate-600">
            Practical instructions for uploading private PDFs, setting AI search scope, and
            verifying answers with backend-checked citations.
          </p>
        </div>

        <button
          type="button"
          onClick={onBackToWorkspace}
          className="min-h-9 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white shadow-2xs transition-colors hover:bg-blue-700"
        >
          Back to workspace
        </button>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[260px_minmax(0,1fr)]">
        <nav
          aria-label="User guide sections"
          className="h-fit rounded-2xl border border-slate-200 bg-white p-4 shadow-xs lg:sticky lg:top-5"
        >
          <p className="text-xs font-semibold tracking-wider text-slate-500 uppercase">
            Contents
          </p>
          <ul className="mt-2.5 grid grid-cols-1 gap-1 sm:grid-cols-2 lg:grid-cols-1">
            {GUIDE_SECTIONS.map((sec) => (
              <li key={sec.id}>
                <a
                  href={`#${sec.id}`}
                  className="block rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 hover:text-slate-900"
                >
                  {sec.title}
                </a>
              </li>
            ))}
          </ul>
        </nav>

        <div className="space-y-4">
          <article id="guide-intro" className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
            <h3 className="text-base font-semibold text-slate-900">1. Introduction to DocuChat</h3>
            <p className="mt-2 text-sm leading-6 text-slate-600">
              DocuChat is a private document question-answering workspace. You upload PDF files into
              your personal library, wait a few moments while DocuChat extracts text and builds a
              searchable vector index, and then ask questions in conversation threads. Every answer
              is generated strictly from passages retrieved from your documents and paired with
              source citations checked by the backend.
            </p>
          </article>

          <article id="guide-getting-started" className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
            <h3 className="text-base font-semibold text-slate-900">
              2. Getting started (Quick-start guide)
            </h3>
            <ol className="mt-3 space-y-2 text-sm leading-6 text-slate-700">
              <li>
                <span className="font-semibold text-slate-900">Step 1 — Upload a PDF:</span> In the{' '}
                <strong>Documents</strong> panel, choose a text-based PDF file (optionally enter a
                custom title) and click <strong>Upload PDF</strong>.
              </li>
              <li>
                <span className="font-semibold text-slate-900">Step 2 — Wait for READY:</span> The
                document card updates automatically while background indexing runs until its badge
                displays <strong>READY</strong>.
              </li>
              <li>
                <span className="font-semibold text-slate-900">Step 3 — Start a chat:</span> In
                the <strong>Conversations</strong> sidebar, click <strong>+ New conversation</strong>{' '}
                (or <strong>Start a conversation</strong> in the main chat panel).
              </li>
              <li>
                <span className="font-semibold text-slate-900">Step 4 — Check AI search scope:</span>{' '}
                By default, DocuChat searches <strong>All ready documents</strong>. To focus on
                specific PDFs, check those documents in the Documents panel.
              </li>
              <li>
                <span className="font-semibold text-slate-900">Step 5 — Ask &amp; verify:</span>{' '}
                Type your question in the chat composer, press <strong>Enter</strong> (or click{' '}
                <strong>Send</strong>), and inspect the answer together with its Verified Sources.
              </li>
            </ol>
          </article>

          <article id="guide-account" className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
            <h3 className="text-base font-semibold text-slate-900">
              3. Creating an account and signing in
            </h3>
            <p className="mt-2 text-sm leading-6 text-slate-600">
              Register with your email address, an optional display name, and a password of at least
              8 characters. After registration or sign-in, the server issues an HTTP-only session
              cookie (valid for 7 days by default) and redirects you to the workspace. Always click{' '}
              <strong>Sign out</strong> in the header when finished on a shared device to revoke
              your active session immediately.
            </p>
          </article>

          <article id="guide-upload" className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
            <h3 className="text-base font-semibold text-slate-900">4. Uploading PDF documents</h3>
            <ul className="mt-2 list-disc space-y-1.5 pl-5 text-sm leading-6 text-slate-600">
              <li>
                <strong>Supported format:</strong> Standard text-based PDF files only (the server
                verifies actual PDF file headers, not just the file extension).
              </li>
              <li>
                <strong>Size &amp; content limits:</strong> Up to <strong>25 MB</strong> per file,{' '}
                <strong>250 pages</strong>, <strong>2,000,000</strong> extracted characters, and{' '}
                <strong>1,500</strong> indexed text chunks per document version.
              </li>
              <li>
                <strong>Queue limits:</strong> Each account can have up to <strong>3</strong>{' '}
                queued uploads waiting at once (and <strong>20</strong> across the server).
              </li>
              <li>
                <strong>Not supported:</strong> Scanned image-only PDFs without embedded text (OCR is
                not performed) and password-protected or encrypted PDFs.
              </li>
            </ul>
          </article>

          <article id="guide-statuses" className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
            <h3 className="text-base font-semibold text-slate-900">
              5. Understanding document statuses
            </h3>
            <dl className="mt-3 grid gap-2.5 sm:grid-cols-2">
              <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-3">
                <dt className="text-xs font-semibold text-amber-900">○ PENDING</dt>
                <dd className="mt-1 text-xs leading-5 text-amber-900">
                  Saved privately and waiting in the background queue for a processing worker.
                </dd>
              </div>
              <div className="rounded-xl border border-blue-200 bg-blue-50/60 p-3">
                <dt className="text-xs font-semibold text-blue-900">◐ PROCESSING</dt>
                <dd className="mt-1 text-xs leading-5 text-blue-900">
                  Extracting page text, creating overlapping chunks, and generating vector
                  embeddings.
                </dd>
              </div>
              <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-3">
                <dt className="text-xs font-semibold text-emerald-900">✓ READY</dt>
                <dd className="mt-1 text-xs leading-5 text-emerald-900">
                  Indexing finished. The active version is ready for AI search and selection.
                </dd>
              </div>
              <div className="rounded-xl border border-red-200 bg-red-50/60 p-3">
                <dt className="text-xs font-semibold text-red-900">! FAILED</dt>
                <dd className="mt-1 text-xs leading-5 text-red-900">
                  Processing stopped (e.g., scanned/empty text, encrypted PDF, limit exceeded, or
                  transient failures after up to 3 attempts). Inspect the error message shown on
                  the card.
                </dd>
              </div>
            </dl>
          </article>

          <article id="guide-conversations" className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
            <h3 className="text-base font-semibold text-slate-900">
              6. Creating and switching conversations
            </h3>
            <p className="mt-2 text-sm leading-6 text-slate-600">
              Use the <strong>Conversations</strong> panel to create separate threads per topic or
              project. Clicking any thread loads its saved messages and citations from the database.
              Up to 6 recent turns of that thread&apos;s history are included when answering
              follow-up questions.
            </p>
          </article>

          <article id="guide-scope" className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
            <h3 className="text-base font-semibold text-slate-900">
              7. Understanding AI search scope and document selection
            </h3>
            <div className="mt-2 space-y-2 text-sm leading-6 text-slate-600">
              <p>
                Checkboxes next to documents do <strong>not</strong> select files for deletion or
                download—they control <strong>AI search scope</strong> (which documents DocuChat
                searches when you send your next question).
              </p>
              <ul className="list-disc space-y-1.5 pl-5">
                <li>
                  <strong>All ready documents (default):</strong> When no individual files are
                  checked, every READY document in your library is searched.
                </li>
                <li>
                  <strong>Filtered scope:</strong> Checking one or more READY documents restricts AI
                  retrieval exclusively to those selected files (up to 25 documents per question).
                </li>
                <li>
                  <strong>Workspace-wide setting:</strong> Your active search scope applies to
                  whichever question you send next—whether in your current thread or a newly created
                  conversation—and does not alter past answers or their saved citations.
                </li>
                <li>
                  Click <strong>All ready documents</strong>, <strong>Clear filter</strong>, or{' '}
                  <strong>Use all ready documents</strong> in the chat header anytime to return to
                  searching your entire library.
                </li>
              </ul>
            </div>
          </article>

          <article id="guide-questions" className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
            <h3 className="text-base font-semibold text-slate-900">8. Asking effective questions</h3>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <div className="rounded-xl border border-emerald-200 bg-emerald-50/40 p-3.5">
                <p className="text-xs font-semibold text-emerald-900">Effective questions</p>
                <ul className="mt-2 list-disc space-y-1 pl-4 text-xs leading-5 text-slate-700">
                  <li>&ldquo;What operating temperature range is specified on the thermal page?&rdquo;</li>
                  <li>&ldquo;List the payment terms and termination notice period in this contract.&rdquo;</li>
                  <li>&ldquo;Summarize the Q1 revenue numbers reported in the financial deck.&rdquo;</li>
                </ul>
              </div>
              <div className="rounded-xl border border-amber-200 bg-amber-50/40 p-3.5">
                <p className="text-xs font-semibold text-amber-900">
                  Questions documents cannot answer
                </p>
                <ul className="mt-2 list-disc space-y-1 pl-4 text-xs leading-5 text-slate-700">
                  <li>&ldquo;What is the weather in Tokyo today?&rdquo; (external live facts)</li>
                  <li>&ldquo;What will next year&apos;s stock price be?&rdquo; (not in the PDF)</li>
                  <li>Facts that only appear inside un-indexed images or excluded documents</li>
                </ul>
              </div>
            </div>
          </article>

          <article id="guide-citations" className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
            <h3 className="text-base font-semibold text-slate-900">
              9. Understanding AI answers and verified citations
            </h3>
            <p className="mt-2 text-sm leading-6 text-slate-600">
              When relevant passages are found, DocuChat renders <strong>Verified Sources</strong>{' '}
              under the assistant&apos;s reply. All citation metadata comes directly from your
              stored document chunks on the backend—never invented by the AI model:
            </p>
            <ul className="mt-2 list-disc space-y-1.5 pl-5 text-sm leading-6 text-slate-600">
              <li>
                <strong>Document title &amp; rank:</strong> Identifies which PDF provided the
                evidence and its retrieval order (up to 6 top chunks within context limits).
              </li>
              <li>
                <strong>Page reference:</strong> Shows the exact page or page range (e.g.,{' '}
                <em>Page 2</em> or <em>Pages 2–3</em>) where the excerpt appears.
              </li>
              <li>
                <strong>Similarity % match:</strong> Derived from cosine similarity between your
                question&apos;s vector embedding and the chunk embedding (passages must meet the
                configured relevance cutoff, 35% by default). Higher percentages indicate closer
                semantic match, though you should always verify the excerpt directly.
              </li>
            </ul>
          </article>

          <article id="guide-abstention" className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
            <h3 className="text-base font-semibold text-slate-900">
              10. Understanding insufficient-evidence responses
            </h3>
            <p className="mt-2 text-sm leading-6 text-slate-600">
              If no uploaded documents are READY, no chunks pass the similarity threshold inside your
              selected scope, or the retrieved excerpts do not actually answer your question,
              DocuChat displays an <strong>Insufficient document evidence</strong> notice and
              produces zero citation cards instead of guessing from general knowledge.
            </p>
          </article>

          <article id="guide-manage" className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
            <h3 className="text-base font-semibold text-slate-900">
              11. Downloading, replacing, and deleting documents
            </h3>
            <ul className="mt-2 list-disc space-y-1.5 pl-5 text-sm leading-6 text-slate-600">
              <li>
                <strong>Download:</strong> Downloads the active (or latest) stored PDF through an
                authenticated endpoint—files are never exposed on public URLs.
              </li>
              <li>
                <strong>Replace:</strong> Uploads a new PDF version under the same document. Your
                previous <strong>READY</strong> version stays searchable until the replacement
                finishes indexing cleanly. If the replacement fails, the previous active version is
                preserved.
              </li>
              <li>
                <strong>Delete:</strong> Opens an inline confirmation. Confirming permanently
                deletes the document, its versions, extracted chunks, embeddings, and stored PDF
                file(s) from disk.
              </li>
            </ul>
          </article>

          <article id="guide-deleted-sources" className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
            <h3 className="text-base font-semibold text-slate-900">
              12. Previous conversations and citations after document deletion
            </h3>
            <p className="mt-2 text-sm leading-6 text-slate-600">
              Deleting a document does not erase your existing conversation threads. The message text
              from past Q&amp;A stays intact, while linked citation cards referencing the deleted
              document are removed and replaced by a <strong>Source unavailable</strong> notice
              explaining that one or more cited documents were deleted afterward.
            </p>
          </article>

          <article id="guide-privacy" className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
            <h3 className="text-base font-semibold text-slate-900">
              13. Privacy and multi-user document isolation
            </h3>
            <p className="mt-2 text-sm leading-6 text-slate-600">
              Every document, chunk, embedding, download request, conversation, and message is
              scoped strictly to your authenticated user ID on the server. Other users cannot see,
              search, cite, download, or delete your files. Passwords are hashed with Argon2id, and
              API requests enforce HTTP-only cookie authentication and CSRF checks.
            </p>
          </article>

          <article id="guide-troubleshooting" className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs">
            <h3 className="text-base font-semibold text-slate-900">
              14. Troubleshooting common errors
            </h3>
            <ul className="mt-2 list-disc space-y-2 pl-5 text-sm leading-6 text-slate-600">
              <li>
                <strong>&ldquo;Uploaded file is not a valid PDF document&rdquo;:</strong> Ensure
                the file is a genuine PDF (not a renamed `.docx`, image, or HTML page).
              </li>
              <li>
                <strong>Document becomes FAILED (empty/scanned or encrypted):</strong> Export or
                unlock the PDF so text can be selected/copied without a password before uploading.
              </li>
              <li>
                <strong>Cannot check a document for AI search scope:</strong> Wait until the card
                badge shows <strong>READY</strong>; `PENDING`, `PROCESSING`, and `FAILED`
                documents without an active version cannot be selected.
              </li>
              <li>
                <strong>Unexpected &ldquo;Insufficient document evidence&rdquo;:</strong> Check the{' '}
                <strong>AI search scope</strong> banner in the Chat header to confirm you did not
                accidentally restrict search to a different PDF, then click{' '}
                <strong>Use all ready documents</strong> or rephrase using terms from your PDF.
              </li>
              <li>
                <strong>Rate-limit or temporary AI provider error:</strong> Wait briefly before
                resending your question or upload; your drafted text remains in the composer so you
                can retry without retyping.
              </li>
            </ul>
          </article>
        </div>
      </div>
    </section>
  );
}
