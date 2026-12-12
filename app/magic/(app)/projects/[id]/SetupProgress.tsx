"use client";

// Live progress of the website's automatic setup: start it, follow each step,
// act on anything it's waiting for (connect an account, approve a cost),
// resume after a problem, or stop it. Refreshes itself while work is going on.

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { cancelSetupAction, resumeSetupAction, setupStatusAction, startSetupAction } from "../../../actions";
import type { SetupView } from "@/lib/magic/workflow/engine";

type PlannedStep = { key: string; title: string; plain: string; requiresApproval: boolean };

const STEP_ICON: Record<string, string> = {
  completed: "✓",
  skipped: "–",
  running: "…",
  queued: "·",
  pending: "·",
  retrying: "↻",
  failed: "!",
  cancelled: "×",
  awaiting_authorisation: "⏸",
  awaiting_approval: "⏸",
  awaiting_external_verification: "…",
};

const TONE: Record<string, string> = {
  completed: "ok",
  partially_complete: "ok",
  failed: "bad",
  cancelled: "",
  awaiting_authorisation: "warn",
  awaiting_approval: "warn",
};

const ACTIVE = new Set(["queued", "running", "retrying", "awaiting_external_verification", "awaiting_authorisation", "awaiting_approval", "pending"]);

export function SetupProgress({ projectId, initial, planned, canWrite, advanced }: { projectId: string; initial: SetupView | null; planned: PlannedStep[]; canWrite: boolean; advanced: boolean }) {
  const router = useRouter();
  const [setup, setSetup] = useState<SetupView | null>(initial);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const active = setup && ACTIVE.has(setup.status);

  useEffect(() => setSetup(initial), [initial]);
  useEffect(() => {
    if (!active) return;
    const fast = setup?.status === "running" || setup?.status === "queued" || setup?.status === "awaiting_external_verification";
    const t = setInterval(async () => {
      const r = await setupStatusAction(projectId);
      if (r.ok) {
        const before = setup?.status;
        setSetup(r.data);
        if (r.data && !ACTIVE.has(r.data.status) && before !== r.data.status) router.refresh();
      }
    }, fast ? 4_000 : 15_000);
    return () => clearInterval(t);
  }, [active, setup?.status, projectId, router, setup]);

  const act = (fn: () => Promise<{ ok: true; data: SetupView } | { ok: false; error: string }>) =>
    start(async () => {
      setError(null);
      const r = await fn();
      if (!r.ok) setError(r.error);
      else setSetup(r.data);
    });

  const steps = setup?.steps ?? planned.map((p) => ({ key: p.key, title: p.title, plain: p.plain, status: "pending", note: null, lastError: null, attempts: 0, actionUrl: null, completedAt: null }));

  return (
    <section className="mg-panel">
      <div className="mg-panel-head">
        <h2>Setup steps</h2>
        <span className={`mg-badge ${setup ? TONE[setup.status] ?? "warn" : ""}`}>{setup ? setup.statusLabel : "Not started"}</span>
      </div>
      <ol className="mg-list" style={{ listStyle: "none" }}>
        {steps.map((s, i) => {
          const plannedStep = planned.find((p) => p.key === s.key);
          const waiting = s.status.startsWith("awaiting_") || s.status === "failed" || s.status === "retrying";
          return (
            <li key={s.key} className="mg-spread" style={{ alignItems: "flex-start" }}>
              <span>
                <span className="mg-faint" style={{ marginRight: 8, display: "inline-block", width: 18 }} aria-hidden>
                  {setup ? STEP_ICON[s.status] ?? "·" : `${i + 1}.`}
                </span>
                <span style={{ fontWeight: setup?.currentStep === s.key ? 600 : undefined }}>{advanced ? s.title : s.plain}</span>
                {!setup && plannedStep?.requiresApproval && (
                  <span className="mg-badge info plain" style={{ marginLeft: 8 }}>
                    Asks for approval
                  </span>
                )}
                {(s.note || s.lastError) && (s.status !== "completed" || advanced) && (
                  <span className="mg-faint" style={{ display: "block", marginLeft: 26, color: s.status === "failed" ? "var(--red)" : undefined }}>
                    {s.status === "failed" || s.status === "retrying" ? s.lastError ?? s.note : s.note}
                    {s.status === "retrying" ? " Trying again shortly." : ""}
                  </span>
                )}
                {waiting && s.actionUrl && (
                  <a href={s.actionUrl.replace(/^https?:\/\/[^/]+/, "")} className="mg-btn mg-btn-sm mg-btn-primary" style={{ marginLeft: 26, marginTop: 6 }}>
                    {s.status === "awaiting_approval" ? "Review and approve" : "Connect accounts"}
                  </a>
                )}
              </span>
              {advanced && <code className="mg-faint">{s.key}</code>}
            </li>
          );
        })}
      </ol>
      <div className="mg-panel-pad mg-stack" style={{ borderTop: "1px solid var(--line)" }}>
        {!setup || setup.status === "cancelled" ? (
          canWrite ? (
            <>
              <p className="mg-faint" style={{ margin: 0 }}>
                Magic will set everything up in your own accounts, one step at a time. Anything that costs money or creates a database
                asks for your approval first. You can close this page; setup keeps going.
              </p>
              <div>
                <button type="button" className="mg-btn mg-btn-primary" disabled={pending} onClick={() => act(() => startSetupAction(projectId))}>
                  {pending ? "Starting…" : setup ? "Start again" : "Start setup"}
                </button>
              </div>
            </>
          ) : (
            <p className="mg-faint" style={{ margin: 0 }}>A workspace owner or admin can start the setup.</p>
          )
        ) : setup.status === "completed" || setup.status === "partially_complete" ? (
          <p className="mg-faint" style={{ margin: 0 }}>
            {setup.status === "completed" ? "Everything is set up." : "Everything available today is set up. Your own domain and email arrive in the next stage of Magic Setup."}
          </p>
        ) : (
          canWrite && (
            <div className="mg-row" style={{ gap: 8, flexWrap: "wrap" }}>
              {(setup.status === "failed" || setup.status.startsWith("awaiting_")) && (
                <button type="button" className="mg-btn mg-btn-sm mg-btn-primary" disabled={pending} onClick={() => act(() => resumeSetupAction(setup.id))}>
                  {setup.status === "failed" ? "Resume" : "Check again now"}
                </button>
              )}
              <button
                type="button"
                className="mg-btn mg-btn-sm"
                disabled={pending}
                onClick={() => {
                  if (window.confirm("Stop the setup? Anything already created stays as it is.")) act(() => cancelSetupAction(setup.id));
                }}
              >
                Stop setup
              </button>
            </div>
          )
        )}
        {setup?.status === "failed" && setup.lastError && <p style={{ color: "var(--red)", margin: 0 }}>{setup.lastError}</p>}
        {error && (
          <p role="alert" style={{ color: "var(--red)", margin: 0 }}>
            {error}
          </p>
        )}
      </div>
    </section>
  );
}
