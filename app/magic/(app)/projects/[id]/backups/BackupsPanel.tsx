"use client";

// Backups and restore (Stage 8b): save a configuration snapshot, see the
// database's own Supabase backups, list every way back, and (with
// point-in-time recovery switched on) ask to restore the database to a
// moment, which only creates an approval request.
//
// The restore time is the only typed input: it auto-saves as a draft and is
// cleared once the request is made. Nothing sensitive is typed here.

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useDraft } from "../../../../_components/useDraft";
import { createSnapshotAction, planRestoreAction, requestPitrAction } from "../../../../actions";
import type { BackupsOverview, MagicBackupView, RestorePlan } from "@/lib/magic/server/backups";

type Props = { projectId: string; canWrite: boolean; initial: BackupsOverview };

const HOW: Record<string, { label: string; tone: string }> = {
  approval: { label: "Magic can do this with your approval", tone: "ok" },
  manual: { label: "You do this", tone: "" },
  unavailable: { label: "Not available", tone: "warn" },
};
const PART: Record<string, string> = { domains: "Domains", dns: "DNS records", env: "Setting names", production: "Live version", code: "Latest commit", database: "Table layout" };

function when(iso: string) {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** A unix time as the value a datetime-local input takes (local time). */
function localInput(unix: number) {
  const d = new Date(unix * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function BackupsPanel({ projectId, canWrite, initial }: Props) {
  const router = useRouter();
  const [snapshots, setSnapshots] = useState<MagicBackupView[]>(initial.snapshots);
  const [plan, setPlan] = useState<RestorePlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [, start] = useTransition();
  const db = initial.database;
  const pitr = useDraft(`db-restore:${projectId}`, { time: "" });

  function snapshot() {
    setError(null);
    setBusy("snap");
    start(async () => {
      const r = await createSnapshotAction(projectId);
      setBusy(null);
      if (!r.ok) return setError(r.error);
      setSnapshots((s) => [r.data, ...s].slice(0, 20));
      router.refresh();
    });
  }

  function options(snapshotId?: string) {
    setError(null);
    setBusy(snapshotId ? `opt-${snapshotId}` : "opt");
    start(async () => {
      const r = await planRestoreAction(projectId, snapshotId ?? null);
      setBusy(null);
      if (!r.ok) return setError(r.error);
      setPlan(r.data);
    });
  }

  return (
    <div className="mg-stack">
      {error && (
        <p role="alert" className="mg-callout" style={{ margin: 0, color: "var(--red)" }}>
          {error}
        </p>
      )}

      <section className="mg-panel">
        <div className="mg-panel-head">
          <h2>Configuration snapshots</h2>
          <button className="mg-btn mg-btn-sm mg-btn-primary" onClick={snapshot} disabled={!canWrite || busy !== null}>
            {busy === "snap" ? "Saving…" : "Take a snapshot"}
          </button>
        </div>
        <div className="mg-panel-pad mg-stack">
          <p className="mg-faint" style={{ margin: 0, fontSize: 13 }}>
            Records everything needed to rebuild your setup: domains and redirects, DNS records, the names of your settings (never their secret values), the live version, the latest commit and your database&apos;s tables. Kept for 180 days.
          </p>
          {snapshots.length === 0 ? (
            <p className="mg-faint" style={{ margin: 0 }}>No snapshots yet.</p>
          ) : (
            snapshots.map((s) => (
              <details key={s.id}>
                <summary>
                  {when(s.createdAt)} · {s.summary ?? s.kind}{" "}
                  {s.status !== "completed" && <span className="mg-badge bad">{s.status}</span>}
                </summary>
                <ul className="mg-faint" style={{ fontSize: 13, paddingLeft: 18 }}>
                  {s.parts.map((p) => (
                    <li key={p.key}>
                      {PART[p.key] ?? p.key}: {p.status === "saved" ? "saved" : p.status === "skipped" ? `not included${p.note ? ` (${p.note})` : ""}` : `failed${p.note ? `: ${p.note}` : ""}`}
                    </li>
                  ))}
                </ul>
                <button className="mg-btn mg-btn-sm" onClick={() => options(s.id)} disabled={busy !== null}>
                  {busy === `opt-${s.id}` ? "Comparing…" : "Compare with now"}
                </button>
              </details>
            ))
          )}
        </div>
      </section>

      <section className="mg-panel">
        <div className="mg-panel-head">
          <h2>Database backups</h2>
          {db && (
            <a className="mg-btn mg-btn-sm" href={db.dashboardUrl} target="_blank" rel="noreferrer">
              Open in Supabase
            </a>
          )}
        </div>
        <div className="mg-panel-pad mg-stack">
          {!db ? (
            <p className="mg-faint" style={{ margin: 0 }}>{initial.databaseProblem ?? "This website doesn't have a database yet."}</p>
          ) : (
            <>
              <p style={{ margin: 0 }}>
                {db.name}
                {db.plan ? <span className="mg-badge info plain" style={{ marginLeft: 8 }}>Supabase {db.plan}</span> : null}
                {db.pitrEnabled ? <span className="mg-badge ok" style={{ marginLeft: 8 }}>Point-in-time recovery</span> : null}
              </p>
              <p className="mg-muted" style={{ margin: 0, fontSize: 14 }}>{db.note}</p>
              {db.backups.length > 0 && (
                <ul className="mg-faint" style={{ fontSize: 13, paddingLeft: 18, margin: 0 }}>
                  {db.backups.slice(0, 7).map((b) => (
                    <li key={b.id || b.insertedAt}>
                      {when(b.insertedAt)} · {b.status.toLowerCase()}
                    </li>
                  ))}
                </ul>
              )}
              <p className="mg-faint" style={{ margin: 0, fontSize: 13 }}>Supabase makes these itself; there&apos;s no way to start one on demand from Magic.</p>
            </>
          )}
        </div>
      </section>

      {db?.pitrEnabled && db.window && (
        <section className="mg-panel">
          <div className="mg-panel-head">
            <h2>Restore the database to a moment</h2>
          </div>
          <form
            className="mg-panel-pad mg-stack"
            onSubmit={(e) => {
              e.preventDefault();
              const t = new Date(pitr.values.time);
              if (Number.isNaN(t.getTime())) return setError("Choose a time to restore to.");
              setError(null);
              setBusy("pitr");
              start(async () => {
                const r = await requestPitrAction(projectId, t.toISOString());
                setBusy(null);
                if (!r.ok) return setError(r.error);
                pitr.clear();
                router.push(r.data.approvalUrl);
              });
            }}
          >
            {pitr.restored && <p className="mg-faint" style={{ margin: 0, fontSize: 13 }}>We kept the time you chose last time.</p>}
            <div className="mg-field">
              <label htmlFor="pitr-time">Restore to (your local time)</label>
              <input id="pitr-time" type="datetime-local" className="mg-input" min={localInput(db.window.earliest)} max={localInput(db.window.latest)} value={pitr.values.time} onChange={(e) => pitr.set("time", e.target.value)} required disabled={!canWrite} />
            </div>
            <p className="mg-faint" style={{ margin: 0, fontSize: 13 }}>
              Between {when(new Date(db.window.earliest * 1000).toISOString())} and {when(new Date(db.window.latest * 1000).toISOString())}. Everything written after that moment is lost, and the database is offline while it restores. You review this on the next screen before anything happens.
            </p>
            <button type="submit" className="mg-btn mg-btn-primary" style={{ alignSelf: "flex-start" }} disabled={!canWrite || busy !== null || !pitr.values.time}>
              {busy === "pitr" ? "Preparing…" : "Review the restore"}
            </button>
          </form>
        </section>
      )}

      <section className="mg-panel">
        <div className="mg-panel-head">
          <h2>Ways back</h2>
          <button className="mg-btn mg-btn-sm" onClick={() => options()} disabled={busy !== null}>
            {busy === "opt" ? "Checking…" : plan ? "Check again" : "Show my options"}
          </button>
        </div>
        <div className="mg-panel-pad mg-stack">
          {!plan ? (
            <p className="mg-faint" style={{ margin: 0 }}>Lists every way to put things back (an earlier version of the website, the database, your settings) and what each takes. Nothing changes.</p>
          ) : plan.options.length === 0 ? (
            <p className="mg-faint" style={{ margin: 0 }}>Nothing to restore from yet: put the website on Vercel or add a database first.</p>
          ) : (
            plan.options.map((o) => (
              <div key={o.key + o.title}>
                <p style={{ margin: 0 }}>
                  <strong>{o.title}</strong> <span className={`mg-badge ${HOW[o.how].tone}`}>{HOW[o.how].label}</span>
                </p>
                <ul className="mg-muted" style={{ fontSize: 13, paddingLeft: 18, margin: "4px 0 0" }}>
                  {o.steps.map((s, i) => (
                    <li key={i}>{s}</li>
                  ))}
                </ul>
                {o.key === "code" && o.how === "approval" && (
                  <a className="mg-btn mg-btn-sm" style={{ marginTop: 6 }} href={`/magic/projects/${projectId}/deployments`}>
                    Choose a version
                  </a>
                )}
                {o.link && o.how === "manual" && (
                  <a className="mg-btn mg-btn-sm" style={{ marginTop: 6 }} href={o.link} target="_blank" rel="noreferrer">
                    Open in Supabase
                  </a>
                )}
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
}
