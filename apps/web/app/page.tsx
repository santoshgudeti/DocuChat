import Link from 'next/link';

const WORKFLOW_STEPS = [
  ['1. Upload PDFs', 'Upload text-based PDFs up to 25 MB into isolated per-user private storage.'],
  ['2. Choose search scope', 'Search across all READY documents or restrict answers to selected files.'],
  ['3. Inspect verified sources', 'Review answers paired with document titles, page ranges, and exact excerpts.'],
] as const;

const TRUST_FEATURES = [
  [
    'Private multi-user isolation',
    'HTTP-only session cookies and server-side ownership checks scope every document, version, and chat to its owner.',
  ],
  [
    'Evidence-grounded answers',
    'Responses are generated strictly from retrieved passages of active READY document versions.',
  ],
  [
    'Abstention over fabrication',
    'When your selected PDFs lack supporting evidence, DocuChat tells you rather than guessing.',
  ],
] as const;

export default function HomePage() {
  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-3.5 sm:px-6">
          <Link href="/" className="flex items-center gap-2.5 text-base font-semibold tracking-tight text-slate-900">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-blue-600 text-sm font-bold text-white">
              D
            </span>
            <span>DocuChat</span>
          </Link>

          <nav aria-label="Primary navigation" className="flex items-center gap-2.5">
            <Link
              href="/login"
              className="rounded-lg px-3 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100"
            >
              Sign in
            </Link>
            <Link
              href="/register"
              className="rounded-lg bg-blue-600 px-3.5 py-2 text-sm font-medium text-white shadow-xs transition-colors hover:bg-blue-700"
            >
              Create account
            </Link>
          </nav>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 py-12 sm:px-6 sm:py-16">
        <section className="max-w-3xl">
          <div className="inline-flex items-center gap-2 rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-700 shadow-2xs">
            <span className="h-1.5 w-1.5 rounded-full bg-blue-600" aria-hidden="true" />
            DocuChat · Private Document Intelligence Workspace
          </div>

          <h1 className="mt-5 text-3xl font-semibold tracking-tight text-slate-900 sm:text-5xl sm:leading-[1.12]">
            Your documents. <span className="text-blue-600">Answers with evidence.</span>
          </h1>

          <p className="mt-5 max-w-2xl text-base leading-7 text-slate-600 sm:text-lg">
            Upload private PDFs, focus AI retrieval on specific documents or your entire ready
            library, and verify every answer against exact page references and excerpts.
          </p>

          <div className="mt-8 flex flex-wrap gap-3">
            <Link
              href="/register"
              className="rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-medium text-white shadow-xs transition-colors hover:bg-blue-700"
            >
              Create account
            </Link>
            <Link
              href="/login"
              className="rounded-lg border border-slate-300 bg-white px-5 py-2.5 text-sm font-medium text-slate-700 shadow-2xs transition-colors hover:bg-slate-50"
            >
              Sign in
            </Link>
            <Link
              href="/dashboard"
              className="rounded-lg border border-slate-200 bg-slate-100 px-5 py-2.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-200"
            >
              Workspace dashboard
            </Link>
          </div>
        </section>

        <section aria-labelledby="how-it-works-heading" className="mt-14">
          <h2 id="how-it-works-heading" className="text-xs font-semibold tracking-wider text-slate-500 uppercase">
            Workflow
          </h2>
          <div className="mt-3 grid gap-4 sm:grid-cols-3">
            {WORKFLOW_STEPS.map(([title, description]) => (
              <div key={title} className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs">
                <h3 className="text-sm font-semibold text-slate-900">{title}</h3>
                <p className="mt-1.5 text-sm leading-6 text-slate-600">{description}</p>
              </div>
            ))}
          </div>
        </section>

        <section aria-labelledby="guarantees-heading" className="mt-8">
          <h2 id="guarantees-heading" className="sr-only">
            Core capabilities
          </h2>
          <div className="grid gap-4 sm:grid-cols-3">
            {TRUST_FEATURES.map(([title, description]) => (
              <article key={title} className="rounded-xl border border-slate-200 bg-slate-50/70 p-5">
                <h3 className="text-sm font-semibold text-slate-900">{title}</h3>
                <p className="mt-1.5 text-sm leading-6 text-slate-600">{description}</p>
              </article>
            ))}
          </div>
        </section>
      </main>
    </div>
  );
}
