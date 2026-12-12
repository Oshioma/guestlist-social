"use client";

// The website's email sending (Resend): choose the sending domain and From
// address, see exactly which DNS records to add (copy buttons), let Magic
// keep checking, send a test email, or stop managing email.
//
// The setup form auto-saves a draft (useDraft) and clears it on submit. It
// holds no passwords or card details: Magic never asks for a Resend key.

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useDraft } from "../../../../_components/useDraft";
import { CopyButton } from "../../../../_components/CopyButton";
import { checkEmailAction, configureEmailAction, removeEmailAction, sendTestEmailAction } from "../../../../actions";
import type { EmailView } from "@/lib/magic/server/email";
import type { EmailRecord } from "@/lib/magic/providers/resend/email";

type Props = { projectId: string; initial: EmailView; canWrite: boolean; websiteName: string };

const STATUS: Record<NonNullable<EmailView["status"]>, { label: string; tone: string }> = {
  verified: { label: "Verified", tone: "ok" },
  dns_required: { label: "Waiting for DNS records", tone: "warn" },
  verifying: { label: "Resend is checking", tone: "warn" },
  pending: { label: "Setting up", tone: "warn" },
  error: { label: "Records not found", tone: "bad" },
};

const CHECK_TONE = (s: string) => (s === "pass" ? "ok" : s === "fail" ? "bad" : s === "missing" ? "warn" : "");
const CHECK_LABEL = (s: string) => (s === "pass" ? "OK" : s === "fail" ? "Failed" : s === "missing" ? "Not set" : s === "pending" ? "Waiting" : "Unknown");

const STEP_LABEL: Record<string, string> = {
  dns: "DNS records on Vercel",
  api_key: "Sending key for the website",
  vercel_env: "Website settings on Vercel",
  supabase_smtp: "Sign-in emails through Resend",
  test_email: "Test email",
};

export function EmailPanel({ projectId, initial, canWrite, websiteName }: Props) {
  const router = useRouter();
  const [v, setV] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [checkedAt, setCheckedAt] = useState<number | null>(null);

  const waiting = v.configured && !v.complete && v.connected;

  // While Resend is still checking, look again every minute.
  useEffect(() => {
    if (!waiting || !canWrite) return;
    const t = setInterval(() => {
      checkEmailAction(projectId).then((r) => {
        if (r.ok) {
          setV(r.data);
          setCheckedAt(Date.now());
        }
      });
    }, 60_000);
    return () => clearInterval(t);
  }, [waiting, canWrite, projectId]);

  const run = (fn: () => Promise<{ ok: true; data: EmailView } | { ok: false; error: string }>, ok?: string) =>
    start(async () => {
      setError(null);
      setNotice(null);
      const r = await fn();
      if (r.ok) {
        setV(r.data);
        setCheckedAt(Date.now());
        if (ok) setNotice(ok);
        router.refresh();
      } else setError(r.error);
    });

  if (!v.available) {
    return <div className="mg-callout">Email sending isn&apos;t switched on in Magic Setup yet.</div>;
  }

  if (!v.connected) {
    return (
      <section className="mg-panel mg-panel-pad mg-stack">
        <h2 style={{ margin: 0 }}>Connect Resend</h2>
        <p className="mg-muted" style={{ margin: 0, fontSize: 14 }}>
          {v.connectionProblem ?? "Your website sends email through your own Resend account. Connect it once and Magic does the rest."}
        </p>
        {canWrite ? (
          <a className="mg-btn mg-btn-primary" style={{ alignSelf: "flex-start" }} href={`/api/magic/oauth/resend/start?return_to=${encodeURIComponent(`/magic/projects/${projectId}/email`)}`}>
            {v.connectionProblem ? "Reconnect Resend" : "Connect Resend"}
          </a>
        ) : (
          <p className="mg-faint" style={{ margin: 0 }}>Ask a workspace owner or admin to connect it.</p>
        )}
      </section>
    );
  }

  return (
    <div className="mg-stack">
      {error && <div className="mg-callout" style={{ borderColor: "var(--red)" }} role="alert">{error}</div>}
      {notice && <div className="mg-callout" role="status">{notice}</div>}

      {v.configured && v.status ? (
        <section className="mg-panel">
          <div className="mg-panel-head">
            <h2>Sending from {v.domain}</h2>
            <span className={`mg-badge ${STATUS[v.status].tone}`}>{STATUS[v.status].label}</span>
          </div>
          <div className="mg-panel-pad mg-stack">
            <p className="mg-muted" style={{ margin: 0, fontSize: 14 }}>
              From <code>{v.fromName ? `${v.fromName} <${v.fromAddress}>` : v.fromAddress}</code>. {v.statusText}
            </p>
            <div className="mg-row" style={{ gap: 8, flexWrap: "wrap" }}>
              <span className={`mg-badge ${CHECK_TONE(v.spf)}`}>SPF: {CHECK_LABEL(v.spf)}</span>
              <span className={`mg-badge ${CHECK_TONE(v.dkim)}`}>DKIM: {CHECK_LABEL(v.dkim)}</span>
              <span className={`mg-badge ${CHECK_TONE(v.dmarc)}`}>DMARC: {CHECK_LABEL(v.dmarc)}</span>
            </div>
            {v.lastError && <p style={{ margin: 0, color: "var(--red)", fontSize: 14 }}>{v.lastError}</p>}
            <Records records={v.records} onVercel={v.steps.dns?.status === "done"} />
            {Object.keys(v.steps).length > 0 && (
              <ul className="mg-list" style={{ margin: 0 }}>
                {Object.entries(v.steps).map(([k, s]) =>
                  s ? (
                    <li key={k} className="mg-spread" style={{ gap: 12 }}>
                      <span>
                        <strong style={{ fontSize: 13 }}>{STEP_LABEL[k] ?? k}</strong>
                        {s.message && <span className="mg-faint" style={{ display: "block", fontSize: 13 }}>{s.message}</span>}
                      </span>
                      <span className={`mg-badge ${s.status === "done" ? "ok" : s.status === "error" ? "bad" : "plain"}`}>
                        {s.status === "done" ? "Done" : s.status === "error" ? "Problem" : "Skipped"}
                      </span>
                    </li>
                  ) : null
                )}
              </ul>
            )}
            {canWrite && (
              <div className="mg-spread" style={{ flexWrap: "wrap", gap: 8 }}>
                <span className="mg-faint" style={{ fontSize: 13 }}>
                  {v.complete ? "Email is fully set up." : "Magic checks every minute while this page is open, and in the background during setup."}
                  {checkedAt ? ` Last checked ${new Date(checkedAt).toLocaleTimeString()}.` : ""}
                </span>
                <span className="mg-row" style={{ gap: 8 }}>
                  {v.status === "verified" && (
                    <button type="button" className="mg-btn mg-btn-sm" disabled={pending} onClick={() => run(() => sendTestEmailAction(projectId), "Test email sent. Check your inbox (and the spam folder).")}>
                      Send a test email
                    </button>
                  )}
                  <button type="button" className="mg-btn mg-btn-sm" disabled={pending} onClick={() => run(() => checkEmailAction(projectId))}>
                    {pending ? "Checking…" : "Check again now"}
                  </button>
                </span>
              </div>
            )}
            {canWrite && (
              <button
                type="button"
                className="mg-btn mg-btn-sm"
                style={{ alignSelf: "flex-start" }}
                disabled={pending}
                onClick={() => {
                  if (!window.confirm(`Stop managing email for ${v.domain} in Magic?\n\nNothing at Resend or on your website changes: the domain stays in Resend and the website keeps its sending key.`)) return;
                  run(() => removeEmailAction(projectId));
                }}
              >
                Stop managing in Magic
              </button>
            )}
          </div>
        </section>
      ) : null}

      {canWrite && (!v.configured || v.status !== "verified") && (
        <SetupForm projectId={projectId} v={v} websiteName={websiteName} busy={pending} onDone={(next) => { setV(next); router.refresh(); }} />
      )}
    </div>
  );
}

function Records({ records, onVercel }: { records: EmailRecord[]; onVercel: boolean }) {
  const todo = records.filter((r) => r.state !== "verified" && r.purpose !== "optional");
  const shown = records.filter((r) => r.purpose !== "optional");
  if (!shown.length) return null;
  return (
    <div className="mg-stack" style={{ gap: 6 }}>
      <p className="mg-muted" style={{ margin: 0, fontSize: 14 }}>
        {todo.length === 0
          ? "All records are in place."
          : onVercel
            ? "Your domain's DNS is on Vercel, so Magic adds these records for you:"
            : "Add these records where your domain's DNS is managed. Use exactly these values:"}
      </p>
      <div style={{ overflowX: "auto" }}>
        <table className="mg-table" style={{ fontSize: 14 }}>
          <thead>
            <tr>
              <th>Type</th>
              <th>Name / Host</th>
              <th>Value</th>
              <th>Priority</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r, n) => (
              <tr key={n}>
                <td><code>{r.type}</code></td>
                <td>
                  <code>{r.host}</code> <CopyButton value={r.host} />
                </td>
                <td style={{ wordBreak: "break-all" }}>
                  <code>{r.value.length > 80 ? `${r.value.slice(0, 77)}…` : r.value}</code> <CopyButton value={r.value} />
                  <span className="mg-faint" style={{ display: "block", fontSize: 12 }}>{r.label}</span>
                </td>
                <td>{r.priority ?? "—"}</td>
                <td>
                  <span className={`mg-badge ${r.state === "verified" ? "ok" : r.state === "failed" ? "bad" : r.required ? "warn" : "plain"}`}>
                    {r.state === "verified" ? (r.purpose === "dmarc" ? "Set" : "Found") : r.state === "failed" ? "Not found" : r.required ? "Waiting" : "Recommended"}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!onVercel && todo.length > 0 && (
        <p className="mg-faint" style={{ margin: 0, fontSize: 13 }}>
          Add these as new records: don&apos;t delete or change existing ones. If the name already has an SPF record (a TXT starting with v=spf1), don&apos;t add a
          second one; ask for help instead. Some providers add your domain to the name automatically, so enter just the part shown. Changes can take a few hours to show up.
        </p>
      )}
    </div>
  );
}

function SetupForm({ projectId, v, websiteName, busy, onDone }: { projectId: string; v: EmailView; websiteName: string; busy: boolean; onDone: (v: EmailView) => void }) {
  const draft = useDraft(`email-setup:${projectId}`, {
    domain: v.domain ?? v.suggestedDomain ?? "",
    fromLocal: v.fromAddress?.split("@")[0] ?? "hello",
    fromName: v.fromName ?? websiteName,
    region: v.region ?? "us-east-1",
  });
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const domain = draft.values.domain.trim().toLowerCase();

  return (
    <section className="mg-panel">
      <div className="mg-panel-head">
        <h2>{v.configured ? "Change the sending details" : "Set up email"}</h2>
      </div>
      <form
        className="mg-panel-pad mg-stack"
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          start(async () => {
            const r = await configureEmailAction(projectId, {
              domain: draft.values.domain,
              fromLocal: draft.values.fromLocal,
              fromName: draft.values.fromName,
              region: draft.values.region,
            });
            if (r.ok) {
              draft.clear();
              onDone(r.data);
            } else setError(r.error);
          });
        }}
      >
        {draft.restored && <p className="mg-faint" style={{ margin: 0, fontSize: 13 }}>We kept what you typed last time.</p>}
        <div className="mg-field">
          <label htmlFor="em-domain">Send from domain</label>
          <input id="em-domain" className="mg-input" placeholder="mybakery.com" autoComplete="off" value={draft.values.domain} onChange={(e) => draft.set("domain", e.target.value)} maxLength={253} required />
          {!v.suggestedDomain && !v.configured && (
            <span className="mg-faint" style={{ fontSize: 13 }}>
              Email needs your own domain. <a href={`/magic/projects/${projectId}/domains`}>Connect one on the Domains page</a> first if you haven&apos;t.
            </span>
          )}
        </div>
        <div className="mg-field">
          <label htmlFor="em-local">From address</label>
          <div className="mg-row" style={{ gap: 6, alignItems: "center" }}>
            <input id="em-local" className="mg-input" style={{ maxWidth: 180 }} autoComplete="off" value={draft.values.fromLocal} onChange={(e) => draft.set("fromLocal", e.target.value)} maxLength={64} />
            <span className="mg-muted">@{domain || "yourdomain.com"}</span>
          </div>
        </div>
        <div className="mg-field">
          <label htmlFor="em-name">Sender name</label>
          <input id="em-name" className="mg-input" autoComplete="off" value={draft.values.fromName} onChange={(e) => draft.set("fromName", e.target.value)} maxLength={60} />
        </div>
        <div className="mg-field">
          <label htmlFor="em-region">Send from</label>
          <select id="em-region" className="mg-input" value={draft.values.region} onChange={(e) => draft.set("region", e.target.value)}>
            <option value="us-east-1">North America (default)</option>
            <option value="eu-west-1">Europe</option>
            <option value="sa-east-1">South America</option>
            <option value="ap-northeast-1">Asia Pacific (Tokyo)</option>
          </select>
        </div>
        <p className="mg-faint" style={{ margin: 0, fontSize: 13 }}>
          Magic adds the domain to your Resend account and shows exactly which records it needs (it adds them itself if your domain&apos;s DNS is on Vercel). It never
          changes your existing records or your inbox (MX) settings. Resend&apos;s free plan covers a small website.
        </p>
        {error && <p role="alert" style={{ margin: 0, color: "var(--red)" }}>{error}</p>}
        <button type="submit" className="mg-btn mg-btn-primary" disabled={pending || busy || !domain} style={{ alignSelf: "flex-start" }}>
          {pending ? "Setting up…" : v.configured ? "Save and check" : "Set up email"}
        </button>
      </form>
    </section>
  );
}
