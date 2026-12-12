"use client";

// The website's Supabase database: ask for one (goes to an approval screen
// first), follow its setup, look at its tables, check its security rules,
// and propose changes (also approved before they run).
//
// The change form auto-saves a draft (useDraft) and clears it on submit.
// It never holds passwords: database passwords stay on the server.

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useDraft } from "../../../../_components/useDraft";
import { reviewSql } from "@/lib/magic/sql-safety";
import {
  advanceDatabaseAction,
  databaseSchemaAction,
  databaseSecurityAction,
  requestDatabaseAction,
  requestMigrationAction,
} from "../../../../actions";
import type { DatabaseInfo, SecurityFinding, TableInfo } from "@/lib/magic/server/supabase";

type Props = {
  projectId: string;
  db: DatabaseInfo | null;
  state: "unavailable" | "not_connected" | "ready";
  orgs: { slug: string; name: string }[];
  pendingApproval: { id: string; summary: string } | null;
  canWrite: boolean;
};

const STATUS: Record<DatabaseInfo["status"], { label: string; tone: string }> = {
  creating: { label: "Creating…", tone: "warn" },
  provisioning: { label: "Supabase is setting it up…", tone: "warn" },
  finishing: { label: "Finishing setup…", tone: "warn" },
  ready: { label: "Ready", tone: "ok" },
  error: { label: "Needs attention", tone: "bad" },
};

const STEP_LABEL: Record<string, string> = {
  keys: "Database address and public key",
  vercel_env: "Added to the website's Vercel settings",
  auth_urls: "Sign-in emails link to the website",
  starter_tables: "Starter tables with security rules",
  redeploy: "Website redeployed",
};

export function DatabasePanel({ projectId, db, state, orgs, pendingApproval, canWrite }: Props) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [org, setOrg] = useState(orgs[0]?.slug ?? "");

  const settingUp = db && db.status !== "ready" && db.status !== "error";
  // While Supabase is working, check back every 20 seconds (each check also runs the next step).
  useEffect(() => {
    if (!settingUp || !canWrite) return;
    const t = setInterval(() => {
      advanceDatabaseAction(projectId).then(() => router.refresh());
    }, 20_000);
    return () => clearInterval(t);
  }, [settingUp, canWrite, projectId, router]);

  const errorBox = error && (
    <p role="alert" className="mg-faint" style={{ marginTop: 8, color: "var(--red)", whiteSpace: "pre-wrap" }}>
      {error}
    </p>
  );

  if (!db) {
    if (pendingApproval) {
      return (
        <div className="mg-callout">
          <strong>Waiting for your approval.</strong> {pendingApproval.summary}.{" "}
          <a href={`/magic/approvals/${pendingApproval.id}`}>Review and approve</a>
        </div>
      );
    }
    if (state === "unavailable") return <p className="mg-faint">Supabase isn&apos;t switched on in Magic Setup yet. Nothing has been created.</p>;
    if (state === "not_connected")
      return (
        <p className="mg-faint">
          Connect your Supabase account first on the <a href="/magic/connect">Connections</a> page. Your database will live in your own Supabase organization.
        </p>
      );
    if (!canWrite) return <p className="mg-faint">No database yet. A workspace owner or admin can set it up.</p>;
    return (
      <div className="mg-stack">
        <p className="mg-faint">
          Magic will show you exactly what it will create, and what it costs, before anything happens. You approve it on the next screen.
        </p>
        {orgs.length > 1 && (
          <div className="mg-field">
            <label htmlFor="sb-org">Supabase organization</label>
            <select id="sb-org" className="mg-input" value={org} onChange={(e) => setOrg(e.target.value)}>
              {orgs.map((o) => (
                <option key={o.slug} value={o.slug}>
                  {o.name}
                </option>
              ))}
            </select>
          </div>
        )}
        <div>
          <button
            type="button"
            className="mg-btn mg-btn-primary"
            disabled={pending}
            onClick={() =>
              start(async () => {
                setError(null);
                const r = await requestDatabaseAction(projectId, org || undefined);
                if (!r.ok) setError(r.error);
                else router.push(`/magic/approvals/${r.data.approvalId}`);
              })
            }
          >
            {pending ? "Checking your Supabase plan…" : "Set up a database"}
          </button>
        </div>
        {errorBox}
      </div>
    );
  }

  const s = STATUS[db.status];
  return (
    <div className="mg-stack">
      <div className="mg-spread" style={{ gap: 12 }}>
        <div>
          <strong>{db.name}</strong>
          <div className="mg-faint">
            {db.organization ? `${db.organization} · ` : ""}
            {db.dashboardUrl ? (
              <a href={db.dashboardUrl} target="_blank" rel="noreferrer">
                Open in Supabase
              </a>
            ) : (
              "Supabase"
            )}
          </div>
        </div>
        <span className={`mg-badge ${s.tone}`}>{s.label}</span>
      </div>
      {db.problem && <p className="mg-faint" style={{ color: "var(--red)" }}>{db.problem}</p>}
      {Object.keys(db.steps).length > 0 && (
        <ul className="mg-faint" style={{ margin: 0, paddingLeft: 18 }}>
          {Object.entries(db.steps).map(([k, v]) => (
            <li key={k}>
              {v?.status === "done" ? "✓" : v?.status === "skipped" ? "–" : "!"} {STEP_LABEL[k] ?? k}
              {v?.status !== "done" && v?.message ? `: ${v.message}` : ""}
            </li>
          ))}
        </ul>
      )}
      {canWrite && db.status !== "ready" && (
        <div>
          <button
            type="button"
            className="mg-btn mg-btn-sm"
            disabled={pending}
            onClick={() =>
              start(async () => {
                setError(null);
                const r = await advanceDatabaseAction(projectId);
                if (!r.ok) setError(r.error);
                router.refresh();
              })
            }
          >
            {pending ? "Checking…" : db.status === "error" ? "Try again" : "Check progress"}
          </button>
        </div>
      )}
      {errorBox}
    </div>
  );
}

export function DatabaseTools({ projectId, canWrite }: { projectId: string; canWrite: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [tables, setTables] = useState<TableInfo[] | null>(null);
  const [findings, setFindings] = useState<SecurityFinding[] | null>(null);
  const draft = useDraft(`db-change:${projectId}`, { name: "", sql: "", explanation: "" });
  const review = draft.values.sql.trim() ? reviewSql(draft.values.sql) : null;

  return (
    <div className="mg-stack">
      <div className="mg-row" style={{ gap: 8, flexWrap: "wrap" }}>
        <button
          type="button"
          className="mg-btn mg-btn-sm"
          disabled={pending}
          onClick={() =>
            start(async () => {
              setError(null);
              const r = await databaseSchemaAction(projectId);
              if (!r.ok) setError(r.error);
              else setTables(r.data.tables);
            })
          }
        >
          Show tables
        </button>
        {canWrite && (
          <button
            type="button"
            className="mg-btn mg-btn-sm"
            disabled={pending}
            onClick={() =>
              start(async () => {
                setError(null);
                const r = await databaseSecurityAction(projectId);
                if (!r.ok) setError(r.error);
                else {
                  setFindings(r.data.findings);
                  router.refresh();
                }
              })
            }
          >
            Check security rules
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="mg-faint" style={{ color: "var(--red)" }}>
          {error}
        </p>
      )}
      {findings && (
        <div className="mg-callout">
          {findings.filter((f) => f.severity !== "info").length === 0 ? (
            <p style={{ margin: 0 }}>✓ Every table has row-level security, and no rule lets signed-out visitors change data.</p>
          ) : null}
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {findings.map((f) => (
              <li key={f.code}>
                <strong>{f.severity === "high" ? "Fix: " : f.severity === "medium" ? "Check: " : "Note: "}</strong>
                {f.title}. <span className="mg-faint">{f.description}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {tables && (
        <div className="mg-stack">
          {tables.length === 0 && <p className="mg-faint">No tables yet.</p>}
          {tables.map((t) => (
            <details key={t.name}>
              <summary>
                <code>{t.name}</code> <span className={`mg-badge ${t.rlsEnabled ? "ok" : "bad"}`}>{t.rlsEnabled ? "protected" : "NOT protected"}</span>{" "}
                <span className="mg-faint">
                  {t.columns.length} columns · {t.policies.length} rules
                </span>
              </summary>
              <ul className="mg-faint" style={{ paddingLeft: 18 }}>
                {t.columns.map((c) => (
                  <li key={c.name}>
                    <code>{c.name}</code> {c.type}
                    {c.nullable ? "" : " (required)"}
                  </li>
                ))}
              </ul>
              {t.policies.length > 0 && (
                <ul className="mg-faint" style={{ paddingLeft: 18 }}>
                  {t.policies.map((p) => (
                    <li key={p.name}>
                      Rule “{p.name}”: {p.command} for {p.roles.join(", ") || "everyone"}
                    </li>
                  ))}
                </ul>
              )}
            </details>
          ))}
        </div>
      )}

      {canWrite && (
        <form
          className="mg-stack"
          onSubmit={(e) => {
            e.preventDefault();
            start(async () => {
              setError(null);
              const r = await requestMigrationAction(projectId, draft.values);
              if (!r.ok) setError(r.error);
              else {
                draft.clear();
                router.push(`/magic/approvals/${r.data.approvalId}`);
              }
            });
          }}
        >
          <h3 style={{ margin: "8px 0 0", fontSize: 15 }}>Propose a database change</h3>
          <p className="mg-faint" style={{ margin: 0 }}>
            Usually Claude writes these for you. Nothing runs until you approve it on the next screen.
            {draft.restored ? " (Restored your unsaved draft.)" : ""}
          </p>
          <div className="mg-field">
            <label htmlFor="mig-name">Short name</label>
            <input id="mig-name" className="mg-input" placeholder="add_bookings_table" value={draft.values.name} onChange={(e) => draft.set("name", e.target.value)} maxLength={60} />
          </div>
          <div className="mg-field">
            <label htmlFor="mig-sql">SQL</label>
            <textarea id="mig-sql" className="mg-input" rows={8} style={{ fontFamily: "ui-monospace, monospace", fontSize: 13 }} value={draft.values.sql} onChange={(e) => draft.set("sql", e.target.value)} />
          </div>
          <div className="mg-field">
            <label htmlFor="mig-why">What it&apos;s for (optional)</label>
            <input id="mig-why" className="mg-input" value={draft.values.explanation} onChange={(e) => draft.set("explanation", e.target.value)} maxLength={2000} />
          </div>
          {review && (
            <ul className="mg-faint" style={{ margin: 0, paddingLeft: 18 }}>
              {review.findings.map((f, i) => (
                <li key={i} style={{ color: f.level === "danger" ? "var(--red)" : undefined }}>
                  {f.message}
                </li>
              ))}
            </ul>
          )}
          <div>
            <button type="submit" className="mg-btn mg-btn-primary mg-btn-sm" disabled={pending || !draft.values.sql.trim() || !draft.values.name.trim()}>
              Review and approve…
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
