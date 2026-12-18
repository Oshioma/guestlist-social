import type { Account, EventEntry, Summary } from "../../shared/types";
import { formatBytes, formatDuration } from "../../shared/units";
import { usePoll } from "../hooks";
import { api } from "../api";
import { Chip, Empty, time, useToast } from "../components";
import { go } from "../App";

export default function Dashboard({ summary: s, refresh }: { summary: Summary | null; refresh: () => void }) {
  const [accounts] = usePoll<Account[]>("/api/accounts", 4000);
  const [events] = usePoll<EventEntry[]>("/api/events?limit=60", 3000);
  const toast = useToast();

  if (!s) return <div className="empty">Loading…</div>;
  if (s.totalWebsites === 0) {
    return (
      <>
        <Head />
        <div className="card">
          <Empty title="Welcome to Oshioma Archives">
            <p>Start by importing the account list you exported from WHM → List Accounts.</p>
            <button className="btn gold" onClick={() => go("import")}>
              Import WHM accounts
            </button>
          </Empty>
        </div>
      </>
    );
  }

  const total = s.totalWebsites || 1;
  const okPct = ((s.verified - s.warnings) / total) * 100;
  const warnPct = (s.warnings / total) * 100;
  const badPct = (s.failed / total) * 100;

  const togglePause = async () => {
    try {
      await api(s.queuePaused ? "/api/jobs/resume" : "/api/jobs/pause", { body: {} });
      refresh();
    } catch (e) {
      toast((e as Error).message, true);
    }
  };

  const active = (accounts ?? []).filter(
    (a) => ["in_progress", "generation_started", "needs_check"].includes(a.backupStatus) || ["downloading", "verifying"].includes(a.downloadStatus) || a.verifyStatus === "verifying",
  );
  const attention = (accounts ?? []).filter((a) => a.verifyStatus === "failed" || a.backupStatus === "failed" || a.downloadStatus === "failed" || a.backupStatus === "needs_check");

  return (
    <>
      <Head>
        <button className="btn" onClick={togglePause}>
          {s.queuePaused ? "▶ Resume processing" : "⏸ Pause processing"}
        </button>
        <button className="btn primary" onClick={() => go("assistant")}>
          Continue backups →
        </button>
      </Head>

      <div className="stats">
        <Stat label="Total websites" value={s.totalWebsites} accent="var(--ink)" />
        <Stat label="Total storage" value={formatBytes(s.totalStorageBytes)} sub="as reported by WHM" accent="var(--blue)" />
        <Stat label="Backed up" value={s.backedUp} sub="downloaded locally" accent="var(--teal)" />
        <Stat label="Verified archives" value={s.verified} sub={s.warnings ? `${s.warnings} with warnings` : "integrity confirmed"} accent="var(--teal)" />
        <Stat label="Pending" value={s.pending} sub={s.needsCheck ? `${s.needsCheck} need a check` : undefined} accent="var(--gold)" />
        <Stat label="Failed" value={s.failed} accent="var(--red)" />
      </div>

      <div className="grid grid-2" style={{ marginBottom: 16 }}>
        <div className="card">
          <h2>Overall progress</h2>
          <div className="big-progress">
            <span className="pct">{s.progressPct.toFixed(0)}%</span>
            <span className="sub">
              {s.verified} of {s.totalWebsites} accounts preserved and verified
            </span>
          </div>
          <div className="progress">
            <span className="ok" style={{ width: `${okPct}%` }} />
            <span className="warn" style={{ width: `${warnPct}%` }} />
            <span className="bad" style={{ width: `${badPct}%` }} />
          </div>
          <div className="legend">
            <span><i style={{ background: "var(--teal)" }} />Verified</span>
            <span><i style={{ background: "var(--amber)" }} />Verified with warnings</span>
            <span><i style={{ background: "var(--red)" }} />Failed</span>
            <span><i style={{ background: "var(--line-2)" }} />Remaining</span>
          </div>
          <dl className="kv" style={{ marginTop: 18 }}>
            <dt>Estimated remaining</dt>
            <dd>
              {s.etaSeconds === null ? <span className="sub">Available after the first account completes</span> : formatDuration(s.etaSeconds)}
            </dd>
            <dt>Observed speed</dt>
            <dd>{s.throughputBytesPerSec ? `${formatBytes(s.throughputBytesPerSec)}/s end-to-end` : "—"}</dd>
            <dt>Now processing</dt>
            <dd>
              {s.queuePaused ? (
                <Chip status="needs_check" label="Paused" />
              ) : s.activeJob ? (
                <>
                  {s.activeJob.label} · {(s.activeJob.progress * 100).toFixed(0)}%
                  <div className="progress thin" style={{ marginTop: 6 }}>
                    <span className="ok" style={{ width: `${s.activeJob.progress * 100}%` }} />
                  </div>
                </>
              ) : (
                <span className="sub">Idle{s.queuedJobs ? ` · ${s.queuedJobs} queued` : ""}</span>
              )}
            </dd>
            {s.automation.running && (
              <>
                <dt>Automation</dt>
                <dd>
                  Step {s.automation.currentStep}/11 · {s.automation.stepLabel}
                </dd>
              </>
            )}
          </dl>
        </div>

        <div className="card">
          <h2>Local storage</h2>
          <dl className="kv">
            <dt>Archive folder</dt>
            <dd className="mono">{s.storage.archiveRoot}</dd>
            <dt>Archives (est.)</dt>
            <dd>{formatBytes(s.storage.estimatedArchiveBytes)}</dd>
            <dt>With extraction</dt>
            <dd>{formatBytes(s.storage.estimatedTotalWithExtractionBytes)} recommended free space</dd>
            <dt>Free on disk</dt>
            <dd>
              {formatBytes(s.storage.freeBytes)}{" "}
              {s.storage.sufficient === false && <Chip status="failed" label="Not enough space" />}
              {s.storage.sufficient === true && <Chip status="verified" label="Enough space" />}
            </dd>
          </dl>
          <h3>Quota alerts</h3>
          {s.quotaAlerts.near + s.quotaAlerts.over === 0 ? (
            <p className="sub">No accounts near or over their disk quota.</p>
          ) : (
            <div className="row">
              {s.quotaAlerts.over > 0 && <Chip status="failed" label={`${s.quotaAlerts.over} over quota`} />}
              {s.quotaAlerts.near > 0 && <Chip status="warning" label={`${s.quotaAlerts.near} near quota (≥90%)`} />}
              <button className="btn small ghost" onClick={() => go("accounts", "filter=quota")}>
                View →
              </button>
            </div>
          )}
          <p className="hint" style={{ marginTop: 12 }}>
            Accounts over quota may have produced incomplete backups on the server. Check those first.
          </p>
        </div>
      </div>

      <div className="grid grid-2">
        <div className="card">
          <h2>Account progress</h2>
          {active.length === 0 && attention.length === 0 && <p className="sub">Nothing in progress right now.</p>}
          {[...active, ...attention.filter((a) => !active.includes(a))].slice(0, 12).map((a) => (
            <div key={a.id} className="row" style={{ padding: "7px 0", borderBottom: "1px solid var(--line-2)" }}>
              <div style={{ minWidth: 0 }}>
                <div className="domain">{a.domain}</div>
                <div className="sub">{a.lastError ?? a.username}</div>
              </div>
              <span className="spacer" />
              <Chip status={a.backupStatus} />
              <Chip status={a.downloadStatus} />
              <Chip status={a.verifyStatus} />
            </div>
          ))}
          <div style={{ marginTop: 12 }}>
            <button className="btn small" onClick={() => go("accounts")}>
              All accounts →
            </button>
          </div>
        </div>
        <div className="card">
          <h2>Activity</h2>
          <ul className="feed">
            {(events ?? []).map((e) => (
              <li key={e.id}>
                <time>{time(e.at)}</time>
                <span className={e.level}>{e.message}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </>
  );
}

function Head({ children }: { children?: React.ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1>Archive dashboard</h1>
        <p>Twenty years of websites, kept safe on this Mac.</p>
      </div>
      <div className="row">{children}</div>
    </div>
  );
}

function Stat({ label, value, sub, accent }: { label: string; value: React.ReactNode; sub?: string; accent?: string }) {
  return (
    <div className="stat" style={{ ["--accent" as string]: accent }}>
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {sub && <div className="stat-sub">{sub}</div>}
    </div>
  );
}
