export default function HomePage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-5xl flex-col justify-center px-6 py-16">
      <div className="mb-8 inline-flex w-fit items-center rounded-full border border-slate-200 bg-white px-3 py-1 text-sm text-slate-600">
        ViralLens take-home · Phase 1 foundation
      </div>
      <h1 className="max-w-3xl text-4xl font-semibold tracking-tight sm:text-6xl">
        Your documents. <span className="text-blue-600">Answers with evidence.</span>
      </h1>
      <p className="mt-6 max-w-2xl text-lg leading-8 text-slate-600">
        DocuChat is the foundation for a private workspace where people can upload documents,
        ask questions, and inspect the sources behind every answer.
      </p>
      <div className="mt-10 grid gap-4 sm:grid-cols-3">
        {[
          ['Private by design', 'Every document will be scoped to its owner.'],
          ['Grounded answers', 'Responses will be backed by retrieved passages.'],
          ['Traceable sources', 'Answers will include document and page references.'],
        ].map(([title, description]) => (
          <section key={title} className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <h2 className="font-medium">{title}</h2>
            <p className="mt-2 text-sm leading-6 text-slate-600">{description}</p>
          </section>
        ))}
      </div>
      <p className="mt-10 text-sm text-slate-500">Phase 1: application scaffold and local infrastructure setup.</p>
    </main>
  );
}
