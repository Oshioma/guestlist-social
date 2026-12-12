"use client";

// The website's health: the latest check (every service in one list), a
// button to check again, and the repairs Magic suggests. Safe repairs run
// straight away; rollback, undo rollback and waking a paused database only
// create an approval request, which this panel opens.
//
// No typed input here, so there is no draft to auto-save.

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { executeRepairAction, runHealthCheckAction } from "../../../../actions";
import { STATUS_WORD, planRepairs, type CheckStatus, type HealthReport, type PlannedRepair, type RepairKind } from "@/lib/magic/maintenance";
import type { RepairOutcome } from "@/lib/magic/server/health";

type Props = { projectId: string; initial: HealthReport | null; canWrite: boolean };

const TONE: Record<CheckStatus, string> = { ok: "ok", warn: "warn", fail: "bad", unknown: "" };
const MARK: Record<CheckStatus, string> = { ok: "✓", warn: "!", fail: "✗", unknown: "?" };
const AREA: Record<string, string> = { accounts: "Accounts", setup: "Setup", repository: "Code", hosting: "Hosting", website: "Website", domains: "Domains", database: "Database", email: "Email" };
const MODE: Record<PlannedRepair["mode"], { label: string; button: string }> = {
  auto: { label: "Magic can do this now", button: "Do it now" },
  approval: { label: "Needs your approval", button: "Review and approve" },
  manual: { label: "Only you can do this", button: "Show me how" },
};
const OUTCOME_TONE: Record<RepairOutcome["outcome"], string> = { done: "ok", approval_needed: "warn", manual: "", not_needed: "", failed: "bad" };

function when(iso: string) {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function HealthPanel({ projectId, initial, canWrite }: Props) {
  const router = useRouter();
  const [report, setReport] = useState(initial);
  const [results, setResults] = useState<RepairOutcome[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [, start] = useTransition();

  const repairs = report ? planRepairs(report.checks) : [];

  function check() {
    setError(null);
    setBusy("check");
    start(async () => {
      const r = await runHealthCheckAction(projectId);
      setBusy(null);
      if (!r.ok) return setError(r.error);
      setReport(r.data);
      setResults([]);
      router.refresh();
    });
  }

  function repair(kind: RepairKind) {
    setError(null);
    setBusy(kind);
    start(async () => {
      const r = await executeRepairAction(projectId, [kind]);
      setBusy(null);
      if (!r.ok) return setError(r.error);
      setReport(r.data.report);
      setResults(r.data.results);
      const link = r.data.results.find((x) => x.approvalUrl)?.approvalUrl;
      if (link) {
        const u = new URL(link);
        if (u.origin === window.location.origin) router.push(u.pathname);
      }
      router.refresh();
    });
  }

  return (
    <div className="mg-stack">
      <section className="mg-panel">
        <div className="mg-panel-head">
          <h2>
            Health {report && <span className={`mg-badge ${TONE[report.overall]}`}>{STATUS_WORD[report.overall]}</span>}
          </h2>
          <button className="mg-btn mg-btn-sm mg-btn-primary" onClick={check} disabled={busy !== null}>
            {busy === "check" ? "Checking…" : report ? "Check again" : "Run a health check"}
          </button>
        </div>
        <div className="mg-panel-pad mg-stack">
          {!report ? (
            <p className="mg-faint" style={{ margin: 0 }}>
              No health check yet. A check looks at your accounts, code, hosting, live address, domains, database and email. It only reads: nothing is changed. Magic also checks live websites once a day.
            </p>
          ) : (
            <>
              <p className="mg-faint" style={{ margin: 0 }}>Last checked {when(report.checkedAt)}. Checking only reads from your accounts; nothing is changed.</p>
              <ul style={{ listStyle: "none", margin: 0, padding: 0 }} className="mg-stack">
                {report.checks.map((c) => (
                  <li key={c.key} className="mg-row" style={{ alignItems: "flex-start", gap: 10 }}>
                    <span className={`mg-badge ${TONE[c.status]}`} aria-label={STATUS_WORD[c.status]} style={{ minWidth: 26, justifyContent: "center" }}>
                      {MARK[c.status]}
                    </span>
                    <div>
                      <strong>{c.title}</strong> <span className="mg-faint">· {AREA[c.area] ?? c.area}</span>
                      <div>{c.detail}</div>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
          {error && (
            <p role="alert" style={{ color: "var(--red)", margin: 0 }}>
              {error}
            </p>
          )}
        </div>
      </section>

      {results.length > 0 && (
        <section className="mg-panel" aria-live="polite">
          <div className="mg-panel-head">
            <h2>What happened</h2>
          </div>
          <ul className="mg-panel-pad mg-stack" style={{ margin: 0, listStyle: "none" }}>
            {results.map((r) => (
              <li key={r.kind}>
                <span className={`mg-badge ${OUTCOME_TONE[r.outcome]}`}>{r.outcome === "approval_needed" ? "Waiting for approval" : r.outcome === "not_needed" ? "Not needed" : r.outcome === "manual" ? "Your turn" : r.outcome === "done" ? "Done" : "Didn't work"}</span>{" "}
                {r.message}
                {r.approvalUrl && (
                  <>
                    {" "}
                    <a href={r.approvalUrl}>Open the approval</a>
                  </>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {report && (
        <section className="mg-panel">
          <div className="mg-panel-head">
            <h2>Suggested repairs</h2>
          </div>
          <div className="mg-panel-pad mg-stack">
            {repairs.length === 0 ? (
              <p className="mg-faint" style={{ margin: 0 }}>
                {report.overall === "ok" ? "Nothing to repair. Everything is working." : "Nothing Magic can repair automatically. The details above say what's needed."}
              </p>
            ) : (
              repairs.map((r) => (
                <div key={r.kind} className="mg-spread" style={{ alignItems: "flex-start", gap: 16 }}>
                  <div>
                    <strong>{r.title}</strong> <span className={`mg-badge ${r.mode === "approval" ? "warn" : ""}`}>{MODE[r.mode].label}</span>
                    <div className="mg-faint">{r.explain}</div>
                    <div className="mg-faint">For: {r.because.join(", ")}</div>
                  </div>
                  {r.mode === "manual" ? (
                    <a href="/magic/connect" className="mg-btn mg-btn-sm">
                      Connect accounts
                    </a>
                  ) : canWrite ? (
                    <button className={`mg-btn mg-btn-sm ${r.mode === "auto" ? "mg-btn-primary" : ""}`} onClick={() => repair(r.kind)} disabled={busy !== null}>
                      {busy === r.kind ? "Working…" : MODE[r.mode].button}
                    </button>
                  ) : (
                    <span className="mg-faint">Ask an owner or admin</span>
                  )}
                </div>
              ))
            )}
          </div>
        </section>
      )}
    </div>
  );
}
