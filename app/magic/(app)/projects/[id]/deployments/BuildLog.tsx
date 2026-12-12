"use client";

// "Show build log" for one deployment. Lines come back already redacted.

import { useState, useTransition } from "react";
import { buildLogsAction } from "../../../../actions";

export function BuildLog({ projectId, deploymentId }: { projectId: string; deploymentId: string }) {
  const [lines, setLines] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <div>
      <button
        type="button"
        className="mg-btn mg-btn-sm"
        disabled={pending}
        onClick={() =>
          lines
            ? setLines(null)
            : start(async () => {
                setError(null);
                const r = await buildLogsAction(projectId, deploymentId);
                if (r.ok) setLines(r.data.lines);
                else setError(r.error);
              })
        }
      >
        {pending ? "Loading…" : lines ? "Hide log" : "Build log"}
      </button>
      {error && (
        <p className="mg-faint" role="alert" style={{ color: "var(--red)", marginTop: 6 }}>
          {error}
        </p>
      )}
      {lines && (
        <pre
          style={{ marginTop: 8, maxHeight: 360, overflow: "auto", fontSize: 12, background: "var(--ink, #111)", color: "#e5e5e5", padding: 12, borderRadius: 8, whiteSpace: "pre-wrap" }}
          aria-label="Build log"
        >
          {lines.length ? lines.join("\n") : "No build output yet."}
        </pre>
      )}
    </div>
  );
}
