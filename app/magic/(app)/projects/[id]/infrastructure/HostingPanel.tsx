"use client";

// The website's hosting on Vercel: set it up (project linked to the GitHub
// repository + first deployment), see the live address and latest
// deployment, publish the latest code, or stop using it in Magic.

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { createHostingAction, deployLatestAction, detachHostingAction } from "../../../../actions";

export type HostingView = {
  name: string;
  dashboardUrl: string | null;
  liveUrl: string | null;
  status: string;
  accountName: string | null;
  problem: string | null;
  latest: { state: string; target: string | null; commitMessage: string | null; createdAt: string | null } | null;
};

type Props = {
  projectId: string;
  hosting: HostingView | null;
  state: "unavailable" | "not_connected" | "needs_repo" | "ready" | "broken";
  accounts: { id: string; name: string }[];
  canWrite: boolean;
};

const LABEL: Record<string, string> = { queued: "Waiting to start", building: "Publishing…", ready: "Live", error: "Failed", canceled: "Cancelled" };
const TONE: Record<string, string> = { queued: "warn", building: "warn", ready: "ok", error: "bad", canceled: "" };

export function HostingPanel({ projectId, hosting, state, accounts, canWrite }: Props) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [account, setAccount] = useState(accounts[0]?.id ?? "");

  const run = (fn: () => Promise<{ ok: boolean; error?: string }>) =>
    start(async () => {
      setError(null);
      const r = await fn();
      if (!r.ok) setError(r.error ?? "Something went wrong.");
      else router.refresh();
    });

  const errorBox = error && (
    <p role="alert" className="mg-faint" style={{ marginTop: 8, color: "var(--red)", whiteSpace: "pre-wrap" }}>
      {linkify(error)}
    </p>
  );

  if (hosting) {
    const busy = hosting.latest && (hosting.latest.state === "queued" || hosting.latest.state === "building");
    return (
      <div>
        <div className="mg-spread" style={{ gap: 12 }}>
          <div>
            {hosting.liveUrl ? (
              <a href={hosting.liveUrl} target="_blank" rel="noreferrer" style={{ fontWeight: 600 }}>
                {hosting.liveUrl.replace(/^https:\/\//, "")}
              </a>
            ) : (
              <strong>Not live yet</strong>
            )}
            <div className="mg-faint">
              Vercel project{" "}
              {hosting.dashboardUrl ? (
                <a href={hosting.dashboardUrl} target="_blank" rel="noreferrer">
                  {hosting.name}
                </a>
              ) : (
                <code>{hosting.name}</code>
              )}
              {hosting.accountName ? ` · ${hosting.accountName}` : ""}
            </div>
          </div>
          {hosting.latest && <span className={`mg-badge ${TONE[hosting.latest.state] ?? ""}`}>{LABEL[hosting.latest.state] ?? hosting.latest.state}</span>}
        </div>
        {hosting.latest && (
          <p className="mg-faint" style={{ marginTop: 6 }}>
            Latest: {hosting.latest.commitMessage ?? "deployment"}
            {hosting.latest.target === "production" ? " (live website)" : " (preview)"}
            {hosting.latest.state === "error" && <> · <a href={`/magic/projects/${projectId}/deployments`}>see what went wrong</a></>}
          </p>
        )}
        {hosting.problem && (
          <p className="mg-faint" style={{ marginTop: 6, color: "var(--red)" }}>
            {hosting.problem}
          </p>
        )}
        {errorBox}
        {canWrite && hosting.status === "active" && (
          <div className="mg-row" style={{ gap: 8, marginTop: 12 }}>
            <button type="button" className="mg-btn mg-btn-sm mg-btn-primary" disabled={pending || !!busy} onClick={() => run(() => deployLatestAction(projectId))}>
              {busy ? "Publishing…" : pending ? "Starting…" : "Publish latest code"}
            </button>
            <button
              type="button"
              className="mg-btn mg-btn-sm"
              disabled={pending}
              onClick={() => {
                if (!confirm("Stop using this Vercel project in Magic? Your website keeps running and nothing on Vercel changes.")) return;
                run(() => detachHostingAction(projectId));
              }}
            >
              Stop using in Magic
            </button>
          </div>
        )}
      </div>
    );
  }

  if (state === "unavailable") return <p className="mg-faint">Vercel isn&apos;t switched on in Magic Setup yet. Nothing has been created.</p>;
  if (state === "needs_repo") return <p className="mg-faint">Create the GitHub repository above first. Vercel publishes your website from it.</p>;
  if (state === "not_connected" || state === "broken")
    return (
      <p className="mg-faint">
        {state === "broken" ? "Magic's access to Vercel has stopped working. " : "Connect Vercel first. "}
        <a href="/magic/connect">Go to Connections</a>
      </p>
    );
  if (!canWrite) return <p className="mg-faint">Not on Vercel yet. A workspace owner or admin can set it up.</p>;

  return (
    <div className="mg-stack">
      <p className="mg-faint">
        Magic creates a Vercel project for this website, links it to your GitHub repository and publishes it. You get a free
        <code> .vercel.app</code> address straight away, and every change pushed to the main branch goes live automatically.
      </p>
      <p className="mg-faint">
        <strong>Cost:</strong> Vercel&apos;s free Hobby plan is for personal, non-commercial websites. A business website needs
        Vercel Pro ($20 per member per month), which you choose in Vercel. Magic never upgrades your plan.
      </p>
      <p className="mg-faint">
        <strong>One step only you can do:</strong> Vercel needs its own GitHub app on your GitHub account to read the
        repository. If it isn&apos;t installed yet, Magic will tell you and give you the link.
      </p>
      {accounts.length > 1 && (
        <div className="mg-field">
          <label htmlFor="vercel-account">Vercel account</label>
          <select id="vercel-account" className="mg-input" value={account} onChange={(e) => setAccount(e.target.value)}>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </div>
      )}
      <div>
        <button type="button" className="mg-btn mg-btn-primary" disabled={pending} onClick={() => run(() => createHostingAction(projectId, account || undefined))}>
          {pending ? "Setting up… (up to a minute)" : "Put it on Vercel"}
        </button>
      </div>
      {errorBox}
    </div>
  );
}

/** Make the one https link in an error message clickable (it's our own text). */
function linkify(text: string) {
  const m = /(https:\/\/[^\s)]+)/.exec(text);
  if (!m) return text;
  return (
    <>
      {text.slice(0, m.index)}
      <a href={m[1]} target="_blank" rel="noreferrer">
        {m[1]}
      </a>
      {text.slice(m.index + m[1].length)}
    </>
  );
}
