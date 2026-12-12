"use client";

// Run the security audit and show what was (and wasn't) checked. Findings
// are recorded, so the table beside this refreshes after a run.
//
// No typed input here, so there is no draft to auto-save.

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { runSecurityAuditAction } from "../../../../actions";
import type { SecurityAudit } from "@/lib/magic/server/security";

const SOURCE_TONE: Record<string, string> = { checked: "ok", skipped: "", unknown: "warn" };
const SOURCE_WORD: Record<string, string> = { checked: "Checked", skipped: "Not set up", unknown: "Couldn't check" };

export function SecurityAuditPanel({ projectId }: { projectId: string }) {
  const router = useRouter();
  const [audit, setAudit] = useState<SecurityAudit | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  return (
    <section className="mg-panel">
      <div className="mg-panel-head">
        <h2>Security audit</h2>
        <button
          className="mg-btn mg-btn-sm mg-btn-primary"
          disabled={pending}
          onClick={() => {
            setError(null);
            start(async () => {
              const r = await runSecurityAuditAction(projectId);
              if (!r.ok) return setError(r.error);
              setAudit(r.data);
              router.refresh();
            });
          }}
        >
          {pending ? "Checking…" : audit ? "Run again" : "Run the audit"}
        </button>
      </div>
      <div className="mg-panel-pad mg-stack">
        {error && <p role="alert" style={{ margin: 0, color: "var(--red)" }}>{error}</p>}
        {!audit ? (
          <p className="mg-faint" style={{ margin: 0 }}>
            Looks at your code&apos;s repository, Vercel settings, database and sign-in rules, the live website&apos;s security headers and your email domain. It only reads: nothing is changed. Anything Magic can&apos;t check is shown as such, never assumed fine.
          </p>
        ) : (
          <>
            <p style={{ margin: 0 }}>
              <strong>{audit.headline}</strong>
            </p>
            <ul className="mg-list" style={{ margin: 0, paddingLeft: 0, listStyle: "none" }}>
              {audit.sources.map((s) => (
                <li key={s.key} className="mg-spread" style={{ gap: 8, fontSize: 14 }}>
                  <span>
                    {s.label}
                    {s.note ? <span className="mg-faint"> · {s.note}</span> : null}
                  </span>
                  <span className={`mg-badge ${SOURCE_TONE[s.status]}`}>{SOURCE_WORD[s.status]}</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </section>
  );
}
