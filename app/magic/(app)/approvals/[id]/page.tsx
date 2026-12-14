// Review one approval request. This page shows exactly the plan that will
// run; approving sends its fingerprint back, so a plan changed after the page
// was opened is refused.

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requireMagicContext } from "@/lib/magic/server/context";
import { MagicError, getProject, type Actor } from "@/lib/magic/server/projects";
import { getApproval, isExpired } from "@/lib/magic/server/approvals";
import { formatDate } from "../../../_components/status";
import { ApprovalDecision } from "./ApprovalDecision";
import type { SqlReview } from "@/lib/magic/sql-safety";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Approve a change" };

const STATUS_TEXT: Record<string, string> = {
  approved: "Approved",
  consumed: "Approved and carried out",
  rejected: "Rejected",
  expired: "Expired: ask again if you still want this",
};

export default async function ApprovalPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await requireMagicContext(`/magic/approvals/${encodeURIComponent(id)}`);
  const actor: Actor = { accountId: ctx.accountId, userId: ctx.user.id, supabase: ctx.supabase, plan: ctx.plan, canWrite: ctx.canWrite, via: "user" };
  let a;
  try {
    a = await getApproval(actor, id);
  } catch (e) {
    if (e instanceof MagicError && e.code === "not_found") notFound();
    throw e;
  }
  const project = a.project_id ? await getProject(actor, a.project_id).catch(() => null) : null;
  const plan = a.plan as Record<string, unknown>;
  const open = a.status === "pending" && !isExpired(a);
  const status = a.status === "pending" && !open ? "expired" : a.status;

  return (
    <div className="mg-stack" style={{ maxWidth: 760 }}>
      <div>
        <p className="mg-faint" style={{ margin: 0 }}>
          {project ? <a href={`/magic/projects/${project.id}`}>{project.name}</a> : "Workspace"} · requested {a.requested_via === "claude" ? "by Claude" : "on the web"} · {formatDate(a.created_at)}
        </p>
        <h1 style={{ margin: "4px 0" }}>{a.summary}</h1>
        <span className={`mg-badge ${a.risk === "high" ? "bad" : a.risk === "medium" ? "warn" : ""}`}>{a.risk === "high" ? "Needs care" : a.risk === "medium" ? "Check before approving" : "Low risk"}</span>
      </div>

      {a.action === "supabase.create_database" && <CreateDatabase plan={plan} />}
      {a.action === "supabase.apply_migration" && <Migration plan={plan} />}
      {a.action === "vercel.buy_domain" && <BuyDomain plan={plan} />}
      {STEPS_ONLY.includes(a.action) && <StepsAndNotes plan={plan} notesKey="warnings" notesTitle="Before you approve" />}
      {a.action === "vercel.prepare_dns_zone" && <DnsRecords plan={plan} />}
      {a.action === "vercel.prepare_dns_zone" && a.result && <DnsMoveResult result={a.result} />}
      {(a.action === "vercel.set_production" || a.action === "supabase.restore_project") && <StepsAndNotes plan={plan} notesKey={a.action === "vercel.set_production" ? "warnings" : "cost_notes"} notesTitle={a.action === "vercel.set_production" ? "Before you approve" : "Cost"} />}

      <section className="mg-panel">
        <div className="mg-panel-pad mg-stack">
          {open ? (
            ctx.canWrite ? (
              <>
                <p className="mg-faint" style={{ margin: 0 }}>
                  Nothing has happened yet. Approving carries out exactly what&apos;s shown above, once. This request expires {formatDate(a.expires_at)}.
                </p>
                <ApprovalDecision
                  id={a.id}
                  fingerprint={String(plan.fingerprint ?? "")}
                  projectId={a.project_id}
                  approveLabel={
                    a.action === "supabase.create_database"
                      ? "Approve and create the database"
                      : a.action === "vercel.set_production"
                        ? plan.mode === "promote"
                          ? "Approve and undo the rollback"
                          : "Approve and roll back"
                        : a.action === "supabase.restore_project"
                          ? "Approve and wake the database"
                          : a.action === "vercel.prepare_dns_zone"
                            ? "Approve and copy the records"
                            : a.action === "vercel.replace_dns_record"
                              ? "Approve and replace the records"
                              : a.action === "vercel.set_redirects"
                                ? "Approve and change the main address"
                                : a.action === "supabase.restore_pitr"
                                  ? "Approve and restore the database"
                          : a.action === "vercel.buy_domain"
                        ? `Approve and buy for $${Number(plan.expected_price ?? 0).toFixed(2)}`
                        : "Approve and apply the change"
                  }
                  danger={(a.action === "supabase.apply_migration" && Boolean((plan.review as SqlReview | undefined)?.destructive)) || a.action === "vercel.buy_domain" || (a.action === "vercel.set_production" && plan.mode === "rollback") || a.action === "vercel.replace_dns_record" || a.action === "supabase.restore_pitr"}
                />
              </>
            ) : (
              <p className="mg-faint" style={{ margin: 0 }}>A workspace owner or admin needs to approve this.</p>
            )
          ) : (
            <>
              <strong>{STATUS_TEXT[status] ?? status}</strong>
              {a.decided_at && <span className="mg-faint">Decided {formatDate(a.decided_at)}</span>}
              {a.error && <p style={{ color: "var(--red)", margin: 0 }}>It didn&apos;t complete: {a.error}</p>}
              {project && (
                <a href={`/magic/projects/${project.id}/${GO_TO[a.action]?.path ?? "database"}`} className="mg-btn mg-btn-sm" style={{ alignSelf: "flex-start" }}>
                  {GO_TO[a.action]?.label ?? "Go to the database"}
                </a>
              )}
            </>
          )}
        </div>
      </section>
    </div>
  );
}

const GO_TO: Record<string, { path: string; label: string }> = {
  "vercel.buy_domain": { path: "domains", label: "Go to domains" },
  "vercel.set_production": { path: "deployments", label: "Go to deployments" },
  "supabase.restore_project": { path: "health", label: "Go to health" },
  "vercel.prepare_dns_zone": { path: "domains", label: "Go to domains" },
  "vercel.replace_dns_record": { path: "domains", label: "Go to domains" },
  "vercel.set_redirects": { path: "domains", label: "Go to domains" },
  "supabase.restore_pitr": { path: "backups", label: "Go to backups" },
};

const STEPS_ONLY = ["vercel.prepare_dns_zone", "vercel.replace_dns_record", "vercel.set_redirects", "supabase.restore_pitr"];

type PlanRecord = { type: string; name: string; value: string; priority?: number; reason?: string };

function DnsRecords({ plan }: { plan: Record<string, unknown> }) {
  const records = Array.isArray(plan.records) ? (plan.records as PlanRecord[]) : [];
  const skipped = Array.isArray(plan.skipped) ? (plan.skipped as PlanRecord[]) : [];
  return (
    <section className="mg-panel">
      <div className="mg-panel-head">
        <h2>Records to copy ({records.length})</h2>
      </div>
      <div className="mg-panel-pad" style={{ overflowX: "auto" }}>
        <table className="mg-table">
          <thead>
            <tr>
              <th>Type</th>
              <th>Name</th>
              <th>Value</th>
            </tr>
          </thead>
          <tbody>
            {records.map((r, i) => (
              <tr key={i}>
                <td>{r.type}</td>
                <td><code>{r.name || "@"}</code></td>
                <td style={{ wordBreak: "break-all" }}>
                  <code>{r.value}</code>
                  {r.priority != null ? ` (priority ${r.priority})` : ""}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {skipped.length > 0 && (
          <details style={{ marginTop: 8 }}>
            <summary className="mg-faint">Not copied ({skipped.length})</summary>
            <ul className="mg-faint" style={{ fontSize: 13, paddingLeft: 18 }}>
              {skipped.map((r, i) => (
                <li key={i}>
                  {r.type} {r.name || "@"} → {r.value}: {r.reason}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </section>
  );
}

function DnsMoveResult({ result }: { result: Record<string, unknown> }) {
  const ns = Array.isArray(result.nameservers) ? (result.nameservers as string[]) : [];
  const failed = Array.isArray(result.failed) ? (result.failed as string[]) : [];
  return (
    <section className="mg-panel">
      <div className="mg-panel-head">
        <h2>Next: switch the nameservers</h2>
      </div>
      <div className="mg-panel-pad mg-stack">
        <p style={{ margin: 0 }}>
          {Number(result.created ?? 0)} record(s) added, {Number(result.existing ?? 0)} already there.
        </p>
        {failed.length > 0 && (
          <ul style={{ margin: 0, paddingLeft: 18, color: "var(--red)" }}>
            {failed.map((f, i) => (
              <li key={i}>{f}</li>
            ))}
          </ul>
        )}
        {ns.length > 0 ? (
          <p style={{ margin: 0 }}>
            At your domain registrar, replace the nameservers with: <code>{ns.join(", ")}</code>. Then run &quot;Check nothing was lost&quot; on the Domains page.
          </p>
        ) : (
          <p className="mg-faint" style={{ margin: 0 }}>Vercel shows the nameservers to use under Domains in its dashboard.</p>
        )}
      </div>
    </section>
  );
}

function StepsAndNotes({ plan, notesKey, notesTitle }: { plan: Record<string, unknown>; notesKey: string; notesTitle: string }) {
  const steps = Array.isArray(plan.steps) ? (plan.steps as string[]) : [];
  const notes = Array.isArray(plan[notesKey]) ? (plan[notesKey] as string[]) : [];
  return (
    <>
      <section className="mg-panel">
        <div className="mg-panel-head">
          <h2>What Magic will do</h2>
        </div>
        <ol className="mg-panel-pad" style={{ margin: 0, paddingLeft: 36 }}>
          {steps.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ol>
      </section>
      {notes.length > 0 && (
        <section className="mg-panel">
          <div className="mg-panel-head">
            <h2>{notesTitle}</h2>
          </div>
          <ul className="mg-panel-pad" style={{ margin: 0, paddingLeft: 36 }}>
            {notes.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function CreateDatabase({ plan }: { plan: Record<string, unknown> }) {
  const steps = Array.isArray(plan.steps) ? (plan.steps as string[]) : [];
  const costs = Array.isArray(plan.cost_notes) ? (plan.cost_notes as string[]) : [];
  const baseline = Array.isArray(plan.baseline) ? (plan.baseline as { name: string; sql: string }[]) : [];
  return (
    <>
      <section className="mg-panel">
        <div className="mg-panel-head">
          <h2>What Magic will do</h2>
        </div>
        <ol className="mg-panel-pad" style={{ margin: 0, paddingLeft: 36 }}>
          {steps.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ol>
      </section>
      <section className="mg-panel">
        <div className="mg-panel-head">
          <h2>Cost</h2>
          <span className={`mg-badge ${plan.free ? "ok" : "warn"}`}>{plan.free ? "Free plan" : "May add a charge"}</span>
        </div>
        <ul className="mg-panel-pad" style={{ margin: 0, paddingLeft: 36 }}>
          {costs.map((c, i) => (
            <li key={i}>{c}</li>
          ))}
        </ul>
      </section>
      {baseline.length > 0 && (
        <section className="mg-panel">
          <div className="mg-panel-head">
            <h2>Starter tables (exact SQL)</h2>
          </div>
          <div className="mg-panel-pad mg-stack">
            {baseline.map((b) => (
              <details key={b.name}>
                <summary>
                  <code>{b.name}</code>
                </summary>
                <pre style={{ whiteSpace: "pre-wrap", fontSize: 12, overflowX: "auto" }}>{b.sql}</pre>
              </details>
            ))}
          </div>
        </section>
      )}
    </>
  );
}

function Migration({ plan }: { plan: Record<string, unknown> }) {
  const review = plan.review as SqlReview | undefined;
  return (
    <>
      {typeof plan.explanation === "string" && plan.explanation && (
        <section className="mg-panel">
          <div className="mg-panel-pad">{plan.explanation}</div>
        </section>
      )}
      {review && (
        <section className="mg-panel">
          <div className="mg-panel-head">
            <h2>Magic&apos;s review</h2>
          </div>
          <ul className="mg-panel-pad" style={{ margin: 0, paddingLeft: 36 }}>
            {review.findings.map((f, i) => (
              <li key={i} style={{ color: f.level === "danger" ? "var(--red)" : undefined }}>
                {f.message}
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="mg-panel">
        <div className="mg-panel-head">
          <h2>Exact SQL: “{String(plan.name)}”</h2>
        </div>
        <pre className="mg-panel-pad" style={{ whiteSpace: "pre-wrap", fontSize: 12, margin: 0, overflowX: "auto" }}>
          {String(plan.sql ?? "")}
        </pre>
      </section>
    </>
  );
}

function BuyDomain({ plan }: { plan: Record<string, unknown> }) {
  const steps = Array.isArray(plan.steps) ? (plan.steps as string[]) : [];
  const c = (plan.contact ?? {}) as Record<string, string | boolean | null | undefined>;
  const price = Number(plan.expected_price ?? 0);
  const renewal = plan.renewal_price ? Number(plan.renewal_price) : null;
  const scrubbed = c.removed === true;
  return (
    <>
      <section className="mg-panel">
        <div className="mg-panel-head">
          <h2>Cost</h2>
          <span className="mg-badge warn">Charges your Vercel account</span>
        </div>
        <div className="mg-panel-pad mg-stack">
          <p style={{ margin: 0, fontSize: 18 }}>
            <strong>{String(plan.domain ?? "")}</strong>: <strong>${price.toFixed(2)}</strong> for 1 year
          </p>
          <p className="mg-muted" style={{ margin: 0 }}>
            {plan.auto_renew !== false
              ? `Renews automatically${renewal ? ` at about $${renewal.toFixed(2)}/year` : ""}. You can turn renewal off in Vercel → Domains.`
              : "Won't renew automatically."}{" "}
            Paid with the payment method on your Vercel account. If Vercel&apos;s price has changed when you approve, nothing is bought.
          </p>
        </div>
      </section>
      <section className="mg-panel">
        <div className="mg-panel-head">
          <h2>What Magic will do</h2>
        </div>
        <ol className="mg-panel-pad" style={{ margin: 0, paddingLeft: 36 }}>
          {steps.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ol>
      </section>
      <section className="mg-panel">
        <div className="mg-panel-head">
          <h2>Registered to</h2>
        </div>
        <div className="mg-panel-pad mg-faint" style={{ fontSize: 14 }}>
          {scrubbed ? (
            <p style={{ margin: 0 }}>
              {String(c.firstName ?? "")} {String(c.lastName ?? "")} ({String(c.country ?? "")}). The full contact details were sent to the registry and removed from Magic.
            </p>
          ) : (
            <p style={{ margin: 0 }}>
              {String(c.firstName ?? "")} {String(c.lastName ?? "")}
              {c.companyName ? `, ${String(c.companyName)}` : ""} · {String(c.email ?? "")} · {String(c.phone ?? "")}
              <br />
              {[c.address1, c.address2, c.city, c.state, c.zip, c.country].filter(Boolean).map(String).join(", ")}
            </p>
          )}
        </div>
      </section>
    </>
  );
}
