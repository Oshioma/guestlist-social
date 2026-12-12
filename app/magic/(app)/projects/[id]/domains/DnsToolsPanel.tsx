"use client";

// Stage 8b domain tools: choose the main address (redirects), snapshot the
// domain's DNS and prepare a move to Vercel DNS, and replace records that
// block the website. Every change only creates an approval request; this
// panel opens it.
//
// The one choice here (main address) auto-saves as a draft and is cleared
// once the request is made. Nothing sensitive is typed.

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useDraft } from "../../../../_components/useDraft";
import { listDnsConflictsAction, planNameserverMoveAction, requestDnsZonePrepAction, requestRecordFixAction, requestRedirectsAction } from "../../../../actions";
import type { NameserverMovePlan, DnsSnapshotView } from "@/lib/magic/server/dns";
import type { Conflict } from "@/lib/magic/dns-ops";
import type { DnsRecord } from "@/lib/magic/domains";

type Props = {
  projectId: string;
  canWrite: boolean;
  hostingReady: boolean;
  domains: { hostname: string; isCanonical: boolean; redirectTo: string | null }[];
  onVercelDns: boolean;
  snapshots: DnsSnapshotView[];
};

const REASON: Record<string, string> = { pre_migration: "Before a move", pre_change: "Before a change", post_change: "After a change", scheduled: "Scheduled" };

function when(iso: string) {
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function RecordTable({ records }: { records: DnsRecord[] }) {
  if (!records.length) return <p className="mg-faint" style={{ margin: 0 }}>No records.</p>;
  return (
    <div style={{ overflowX: "auto" }}>
      <table className="mg-table">
        <thead>
          <tr>
            <th>Type</th>
            <th>Name</th>
            <th>Value</th>
          </tr>
        </thead>
        <tbody>
          {records.slice(0, 100).map((r, i) => (
            <tr key={`${r.type}-${r.name}-${i}`}>
              <td>{r.type}</td>
              <td><code>{r.name || "@"}</code></td>
              <td style={{ wordBreak: "break-all" }}>
                <code>{r.value}</code>
                {r.priority != null ? <span className="mg-faint"> (priority {r.priority})</span> : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function DnsToolsPanel({ projectId, canWrite, hostingReady, domains, onVercelDns, snapshots }: Props) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [plan, setPlan] = useState<NameserverMovePlan | null>(null);
  const [conflicts, setConflicts] = useState<Conflict[] | null>(null);
  const [, start] = useTransition();
  const current = domains.find((d) => d.isCanonical)?.hostname ?? domains[0]?.hostname ?? "";
  const draft = useDraft(`domain-primary:${projectId}`, { primary: current });

  function run<T>(key: string, fn: () => Promise<{ ok: true; data: T } | { ok: false; error: string }>, done: (d: T) => void) {
    setError(null);
    setBusy(key);
    start(async () => {
      const r = await fn();
      setBusy(null);
      if (!r.ok) return setError(r.error);
      done(r.data);
    });
  }
  const openApproval = (d: { approvalUrl: string }) => router.push(d.approvalUrl);

  if (!domains.length) return null;

  return (
    <div className="mg-stack">
      {error && (
        <p role="alert" className="mg-callout" style={{ margin: 0, color: "var(--red)" }}>
          {error}
        </p>
      )}

      {domains.length > 1 && (
        <section className="mg-panel">
          <div className="mg-panel-head">
            <h2>Main address</h2>
          </div>
          <form
            className="mg-panel-pad mg-stack"
            onSubmit={(e) => {
              e.preventDefault();
              run("redirect", () => requestRedirectsAction(projectId, { primary: draft.values.primary }), (d) => {
                draft.clear();
                openApproval(d);
              });
            }}
          >
            {draft.restored && draft.values.primary !== current && <p className="mg-faint" style={{ margin: 0, fontSize: 13 }}>We kept your choice from last time.</p>}
            <div className="mg-field">
              <label htmlFor="dns-primary">Visitors end up on</label>
              <select id="dns-primary" className="mg-input" value={draft.values.primary} onChange={(e) => draft.set("primary", e.target.value)} disabled={!canWrite}>
                {domains.map((d) => (
                  <option key={d.hostname} value={d.hostname}>
                    {d.hostname}
                    {d.isCanonical ? " (now)" : ""}
                  </option>
                ))}
              </select>
            </div>
            <p className="mg-faint" style={{ margin: 0, fontSize: 13 }}>
              The other address sends visitors here with a permanent (308) redirect. Changing it needs your approval on the next screen.
            </p>
            <button type="submit" className="mg-btn mg-btn-primary" style={{ alignSelf: "flex-start" }} disabled={!canWrite || !hostingReady || busy !== null || draft.values.primary === current}>
              {busy === "redirect" ? "Preparing…" : "Review the change"}
            </button>
          </form>
        </section>
      )}

      <section className="mg-panel">
        <div className="mg-panel-head">
          <h2>{onVercelDns ? "DNS on Vercel" : "Move DNS to Vercel (optional)"}</h2>
          <button className="mg-btn mg-btn-sm" onClick={() => run("plan", () => planNameserverMoveAction(projectId), (d) => { setPlan(d); router.refresh(); })} disabled={busy !== null}>
            {busy === "plan" ? "Looking up records…" : onVercelDns ? "Check nothing was lost" : "Snapshot and plan"}
          </button>
        </div>
        <div className="mg-panel-pad mg-stack">
          {!plan ? (
            <p className="mg-faint" style={{ margin: 0 }}>
              {onVercelDns
                ? "Compares what your domain serves now with the snapshot Magic took before the move, so a lost email or verification record is caught."
                : "With Vercel's nameservers, Magic can set up every record for you. First Magic takes a snapshot of your current records and lists exactly what must be copied, so email and verification records aren't lost. Nothing changes until you approve, and you switch nameservers at your registrar yourself."}
            </p>
          ) : (
            <>
              <p style={{ margin: 0 }}>
                <strong>{plan.apex}</strong> uses <code>{plan.nameservers.join(", ")}</code>. Snapshot saved ({plan.snapshot?.records.length ?? 0} records).
              </p>
              {plan.onVercelDns ? (
                !plan.check ? (
                  <p className="mg-faint" style={{ margin: 0 }}>There&apos;s no snapshot from before the move, so Magic can&apos;t compare.</p>
                ) : plan.check.missing.length ? (
                  <>
                    <p style={{ margin: 0 }}>
                      <span className="mg-badge bad">{plan.check.missing.length} missing</span> compared with {when(plan.check.baselineAt)}
                      {plan.check.critical.length ? ` (${plan.check.critical.length} critical: add these on Vercel → Domains first)` : ""}.
                    </p>
                    <RecordTable records={plan.check.missing} />
                  </>
                ) : (
                  <p style={{ margin: 0 }}>
                    <span className="mg-badge ok">All there</span> Everything from the snapshot of {when(plan.check.baselineAt)} is still served.
                  </p>
                )
              ) : plan.plan ? (
                <>
                  <h3 style={{ margin: 0, fontSize: 15 }}>Records to copy to Vercel DNS ({plan.plan.copy.length})</h3>
                  <RecordTable records={plan.plan.copy} />
                  {plan.plan.skipped.length > 0 && (
                    <details>
                      <summary className="mg-faint">Not copied ({plan.plan.skipped.length})</summary>
                      <ul className="mg-faint" style={{ fontSize: 13, paddingLeft: 18 }}>
                        {plan.plan.skipped.map((s, i) => (
                          <li key={i}>
                            {s.record.type} {s.record.name || "@"} → {s.record.value}: {s.reason}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                  <ul className="mg-muted" style={{ fontSize: 13, paddingLeft: 18, margin: 0 }}>
                    {plan.plan.warnings.map((w) => (
                      <li key={w}>{w}</li>
                    ))}
                  </ul>
                  {plan.zone?.intendedNameservers.length ? (
                    <p className="mg-faint" style={{ margin: 0, fontSize: 13 }}>
                      After copying, set these nameservers at your registrar: <code>{plan.zone.intendedNameservers.join(", ")}</code>
                    </p>
                  ) : null}
                  <button className="mg-btn mg-btn-primary" style={{ alignSelf: "flex-start" }} disabled={!canWrite || !hostingReady || busy !== null} onClick={() => run("prep", () => requestDnsZonePrepAction(projectId), openApproval)}>
                    {busy === "prep" ? "Preparing…" : "Review copying these records"}
                  </button>
                  {!hostingReady && <p className="mg-faint" style={{ margin: 0, fontSize: 13 }}>Put the website on Vercel first.</p>}
                </>
              ) : null}
              <ul className="mg-faint" style={{ fontSize: 13, paddingLeft: 18, margin: 0 }}>
                {plan.limits.map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
            </>
          )}
        </div>
      </section>

      {onVercelDns && hostingReady && (
        <section className="mg-panel">
          <div className="mg-panel-head">
            <h2>Records in the way</h2>
            <button className="mg-btn mg-btn-sm" onClick={() => run("conflicts", () => listDnsConflictsAction(projectId), (d) => setConflicts(d.conflicts))} disabled={busy !== null}>
              {busy === "conflicts" ? "Checking…" : "Check"}
            </button>
          </div>
          <div className="mg-panel-pad mg-stack">
            {conflicts === null ? (
              <p className="mg-faint" style={{ margin: 0 }}>Finds old records on Vercel DNS that point your website&apos;s addresses somewhere else. Magic never replaces a record without your approval.</p>
            ) : conflicts.length === 0 ? (
              <p style={{ margin: 0 }}><span className="mg-badge ok">Clear</span> Nothing is in the way.</p>
            ) : (
              <>
                <ul style={{ margin: 0, paddingLeft: 18, fontSize: 14 }}>
                  {conflicts.map((c) => (
                    <li key={c.existing.id}>
                      <code>{c.fqdn}</code>: {c.existing.type} <code>{c.existing.value}</code>, needs {c.wanted.type} <code>{c.wanted.value}</code>
                    </li>
                  ))}
                </ul>
                <button className="mg-btn mg-btn-primary" style={{ alignSelf: "flex-start" }} disabled={!canWrite || busy !== null} onClick={() => run("fix", () => requestRecordFixAction(projectId), openApproval)}>
                  {busy === "fix" ? "Preparing…" : "Review replacing them"}
                </button>
              </>
            )}
          </div>
        </section>
      )}

      {snapshots.length > 0 && (
        <section className="mg-panel">
          <div className="mg-panel-head">
            <h2>DNS snapshots</h2>
          </div>
          <div className="mg-panel-pad mg-stack">
            <p className="mg-faint" style={{ margin: 0, fontSize: 13 }}>Copies of your records taken before and after every change, to compare or put something back by hand.</p>
            {snapshots.map((s) => (
              <details key={s.id}>
                <summary>
                  {when(s.capturedAt)} · {REASON[s.reason] ?? s.reason} · {s.records.length} records <span className="mg-faint">({s.source === "vercel_api" ? "from Vercel" : "from public DNS"})</span>
                </summary>
                <RecordTable records={s.records} />
              </details>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
