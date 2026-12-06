/** A short "how this works" box under a page's title: numbered steps in plain words. */
export function Help({ steps, title = "How this works" }: { steps: React.ReactNode[]; title?: string }) {
  return (
    <div className="help">
      <strong>{title}</strong>
      <ol>{steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
    </div>
  );
}
