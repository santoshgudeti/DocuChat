import Link from 'next/link';

export default function HomePage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-5xl flex-col justify-center px-6 py-16">
      <div className="mb-8 inline-flex w-fit items-center rounded-full border border-slate-200 bg-white px-3 py-1 text-sm text-slate-600">
        DocuChat · Multi-user private document workspace
      </div>
      <h1 className="max-w-3xl text-4xl font-semibold tracking-tight sm:text-6xl">
        Your documents. <span className="text-blue-600">Answers with evidence.</span>
      </h1>
      <p className="mt-6 max-w-2xl text-lg leading-8 text-slate-600">
        Sign in or create an account to access your private document workspace. Every document,
        version, and conversation is strictly isolated to its owner.
      </p>

      <div className="mt-8 flex flex-wrap gap-3">
        <Link
          href="/register"
          className="rounded-lg bg-blue-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-blue-700"
        >
          Create account
        </Link>
        <Link
          href="/login"
          className="rounded-lg border border-slate-300 bg-white px-5 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
        >
          Sign in
        </Link>
        <Link
          href="/dashboard"
          className="rounded-lg border border-slate-200 bg-slate-100 px-5 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-200"
        >
          Workspace dashboard
        </Link>
      </div>

      <div className="mt-10 grid gap-4 sm:grid-cols-3">
        {[
          ['Private by design', 'HTTP-only sessions and backend ownership enforcement on every query.'],
          ['Grounded answers', 'Responses will be backed by retrieved passages from active versions.'],
          ['Traceable sources', 'Answers will include document and page references.'],
        ].map(([title, description]) => (
          <section key={title} className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <h2 className="font-medium">{title}</h2>
            <p className="mt-2 text-sm leading-6 text-slate-600">{description}</p>
          </section>
        ))}
      </div>
    </main>
  );
}
