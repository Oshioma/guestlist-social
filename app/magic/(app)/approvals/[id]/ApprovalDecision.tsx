"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { approveAction, rejectAction } from "../../../actions";

export function ApprovalDecision({ id, fingerprint, projectId, approveLabel, danger }: { id: string; fingerprint: string; projectId: string | null; approveLabel: string; danger: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(!danger);
  return (
    <div className="mg-stack">
      {danger && (
        <label className="mg-row" style={{ gap: 8, alignItems: "flex-start" }}>
          <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
          <span>I understand this can&apos;t be undone.</span>
        </label>
      )}
      <div className="mg-row" style={{ gap: 8 }}>
        <button
          type="button"
          className="mg-btn mg-btn-primary"
          disabled={pending || !confirmed}
          onClick={() =>
            start(async () => {
              setError(null);
              const r = await approveAction(id, fingerprint);
              if (!r.ok) {
                setError(r.error);
                router.refresh();
              } else router.push(projectId ? `/magic/projects/${projectId}/database` : "/magic/dashboard");
            })
          }
        >
          {pending ? "Working…" : approveLabel}
        </button>
        <button
          type="button"
          className="mg-btn"
          disabled={pending}
          onClick={() =>
            start(async () => {
              setError(null);
              const r = await rejectAction(id);
              if (!r.ok) setError(r.error);
              router.refresh();
            })
          }
        >
          Reject
        </button>
      </div>
      {error && (
        <p role="alert" className="mg-faint" style={{ color: "var(--red)", whiteSpace: "pre-wrap" }}>
          {error}
        </p>
      )}
    </div>
  );
}
