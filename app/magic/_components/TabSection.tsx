// Shared shell for a project tab: a plain-English intro, then either a data
// table or an honest empty state saying when the capability arrives.

export type Column<T> = { key: string; label: string; render: (row: T) => React.ReactNode; advanced?: boolean };

export function TabSection<T>({
  title,
  intro,
  rows,
  columns,
  advanced,
  emptyTitle,
  emptyBody,
  aside,
}: {
  title: string;
  intro: string;
  rows: T[];
  columns: Column<T>[];
  advanced: boolean;
  emptyTitle: string;
  emptyBody: React.ReactNode;
  aside?: React.ReactNode;
}) {
  const cols = columns.filter((c) => advanced || !c.advanced);
  return (
    <div className="mg-grid-2">
      <section className="mg-panel">
        <div className="mg-panel-head">
          <h2>{title}</h2>
        </div>
        <p className="mg-panel-pad mg-muted" style={{ paddingBottom: 0, fontSize: 14 }}>
          {intro}
        </p>
        {rows.length === 0 ? (
          <div className="mg-empty">
            <strong>{emptyTitle}</strong>
            {emptyBody}
          </div>
        ) : (
          <div className="mg-table-wrap" tabIndex={0} role="region" aria-label="Scrollable table" style={{ marginTop: 12 }}>
            <table className="mg-table">
              <thead>
                <tr>
                  {cols.map((c) => (
                    <th key={c.key}>{c.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i}>
                    {cols.map((c) => (
                      <td key={c.key}>{c.render(r)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <div className="mg-stack">{aside}</div>
    </div>
  );
}

export function StageNote({ stage, children }: { stage: string; children: React.ReactNode }) {
  return (
    <section className="mg-panel mg-panel-pad">
      <span className="mg-badge info plain">{stage}</span>
      <p className="mg-faint" style={{ marginTop: 8 }}>
        {children}
      </p>
    </section>
  );
}
