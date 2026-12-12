"use client";

// Roll the live website back to an earlier working version, or undo a
// rollback. Both only create an approval request; this sends the person to
// review it. Nothing changes on Vercel until they approve.

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { requestRollbackAction } from "../../../../actions";

export type RollbackView = {
  currentLabel: string | null;
  rolledBack: boolean;
  changing: boolean;
  canUndo: boolean;
  targets: { id: string; label: string; createdAt: string | null }[];
};

export function RollbackPanel({ projectId, view, canWrite }: { projectId: string; view: RollbackView; canWrite: boolean }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [, start] = useTransition();

  function ask(input: { deploymentId?: string; undo?: boolean }, key: string) {
    setError(null);
    setBusy(key);
    start(async () => {
      const r = await requestRollbackAction(projectId, input);
      setBusy(null);
      if (!r.ok) return setError(r.error);
      router.push(r.data.approvalUrl);
    });
  }

  return (
    <section className="mg-panel">
      <div className="mg-panel-head">
        <h2>Live version</h2>
        {view.rolledBack && <span className="mg-badge warn">Rolled back</span>}
      </div>
      <div className="mg-panel-pad mg-stack">
        <p style={{ margin: 0 }}>{view.currentLabel ? <>Visitors see {view.currentLabel}.</> : "No version is live yet."}</p>
        {view.changing && <p className="mg-faint" style={{ margin: 0 }}>Vercel is switching the live version right now.</p>}
        {view.rolledBack && (
          <div className="mg-stack">
            <p className="mg-faint" style={{ margin: 0 }}>
              While the website is rolled back, new code you push is published as a preview but doesn&apos;t go live. Undo the rollback once the problem is fixed.
            </p>
            {canWrite && view.canUndo && (
              <button className="mg-btn mg-btn-sm" style={{ alignSelf: "flex-start" }} disabled={busy !== null} onClick={() => ask({ undo: true }, "undo")}>
                {busy === "undo" ? "Preparing…" : "Undo the rollback"}
              </button>
            )}
          </div>
        )}
        {view.targets.length > 0 && (
          <details>
            <summary>Roll back to an earlier version</summary>
            <p className="mg-faint">
              If the latest change broke something, put an earlier working version back while it&apos;s fixed. You&apos;ll review and approve it first. On Vercel&apos;s free plan only the previous version is available.
            </p>
            <ul style={{ listStyle: "none", padding: 0, margin: 0 }} className="mg-stack">
              {view.targets.map((t) => (
                <li key={t.id} className="mg-spread">
                  <span>
                    {t.label}
                    {t.createdAt && <span className="mg-faint"> · {new Date(t.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</span>}
                  </span>
                  {canWrite ? (
                    <button className="mg-btn mg-btn-sm" disabled={busy !== null} onClick={() => ask({ deploymentId: t.id }, t.id)}>
                      {busy === t.id ? "Preparing…" : "Roll back to this"}
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          </details>
        )}
        {error && (
          <p role="alert" style={{ color: "var(--red)", margin: 0 }}>
            {error}
          </p>
        )}
      </div>
    </section>
  );
}
