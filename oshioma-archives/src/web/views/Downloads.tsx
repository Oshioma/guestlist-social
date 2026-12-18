import { useState } from "react";
import type { Account, Job, Settings, Summary, UnmatchedDownload } from "../../shared/types";
import { formatBytes } from "../../shared/units";
import { usePoll } from "../hooks";
import { api } from "../api";
import { Chip, time, useToast } from "../components";

export default function Downloads({ summary, refresh }: { summary: Summary | null; refresh: () => void }) {
  const [jobs, , reloadJobs] = usePoll<Job[]>("/api/jobs", 1500);
  const [unmatched, , reloadUnmatched] = usePoll<UnmatchedDownload[]>("/api/downloads/unmatched", 3000);
  const [accounts] = usePoll<Account[]>("/api/accounts", 0);
  const [settings] = usePoll<Settings>("/api/settings", 0);
  const [assign, setAssign] = useState<Record<string, number>>({});
  const toast = useToast();

  const call = async (path: string, body: unknown = {}) => {
    try {
      const r = await api<{ queued?: number }>(path, { body });
      reloadJobs();
      reloadUnmatched();
      refresh();
      return r;
    } catch (e) {
      toast((e as Error).message, true);
    }
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Downloads &amp; queue</h1>
          <p>
            Watching <span className="mono">{settings?.watchFolder}</span> for <span className="mono">backup-…_user.tar.gz</span> files.
          </p>
        </div>
        <div className="row">
          <button
            className="btn"
            onClick={async () => {
              const r = await call("/api/downloads/scan");
              if (r) toast(`Scan complete: ${r.queued ?? 0} new file(s) queued.`);
            }}
          >
            Scan now
          </button>
          <button className="btn primary" onClick={() => call(summary?.queuePaused ? "/api/jobs/resume" : "/api/jobs/pause")}>
            {summary?.queuePaused ? "▶ Resume" : "⏸ Pause"}
          </button>
        </div>
      </div>

      {summary?.queuePaused && (
        <div className="notice warn" style={{ marginBottom: 16 }}>
          Processing is paused. Nothing is lost — work continues from where it stopped when you resume, even after quitting the app.
        </div>
      )}

      {unmatched && unmatched.length > 0 && (
        <div className="card" style={{ marginBottom: 16 }}>
          <h2>Downloads that need an account ({unmatched.length})</h2>
          <p className="hint">These archives didn't match an imported cPanel username. Choose the account each belongs to.</p>
          {unmatched.map((u) => (
            <div key={u.path} className="row" style={{ padding: "8px 0", borderBottom: "1px solid var(--line-2)" }}>
              <div>
                <div className="mono">{u.fileName}</div>
                <div className="sub">
                  {formatBytes(u.sizeBytes)}
                  {u.guessedUsername ? ` · looks like user “${u.guessedUsername}”` : ""}
                </div>
              </div>
              <span className="spacer" />
              <select value={assign[u.path] ?? ""} onChange={(e) => setAssign({ ...assign, [u.path]: Number(e.target.value) })}>
                <option value="">Choose account…</option>
                {(accounts ?? []).map((a) => (
                  <option key={a.id} value={a.id}>{a.domain} ({a.username})</option>
                ))}
              </select>
              <button className="btn small" disabled={!assign[u.path]} onClick={() => call("/api/downloads/assign", { path: u.path, accountId: assign[u.path] })}>
                Assign
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="table-wrap">
        <table className="t">
          <thead>
            <tr><th>Job</th><th>Status</th><th style={{ width: 220 }}>Progress</th><th>Created</th><th>Details</th><th /></tr>
          </thead>
          <tbody>
            {(jobs ?? []).map((j) => (
              <tr key={j.id} style={{ cursor: "default" }}>
                <td>{j.label}</td>
                <td><Chip status={j.status} /></td>
                <td>
                  <div className="progress thin">
                    <span className={j.status === "failed" ? "bad" : "ok"} style={{ width: `${(j.status === "done" ? 1 : j.progress) * 100}%` }} />
                  </div>
                </td>
                <td className="sub">{time(j.createdAt)}</td>
                <td className="sub" style={{ maxWidth: 360 }}>{j.error ?? (j.attempts > 1 ? `attempt ${j.attempts}` : "")}</td>
                <td>
                  {(j.status === "failed" || j.status === "cancelled") && <button className="btn small" onClick={() => call(`/api/jobs/${j.id}/retry`)}>Retry</button>}
                  {j.status === "queued" && <button className="btn small ghost" onClick={() => call(`/api/jobs/${j.id}/cancel`)}>Cancel</button>}
                </td>
              </tr>
            ))}
            {jobs && jobs.length === 0 && (
              <tr><td colSpan={6} className="sub" style={{ textAlign: "center", padding: 30 }}>No jobs yet. Downloads appear here as soon as they're detected.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}
