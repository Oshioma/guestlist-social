"use client";

// Support actions. Each needs a reason, which is recorded in the customer's
// activity log. Drafts (plan, end date, reason) survive a refresh and are
// cleared once the action succeeds; nothing secret is ever typed here.

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useDraft } from "../../../../_components/useDraft";
import { grantCompAction, revokeCompAction, supportResumeWorkflowAction } from "../../../../commercial-actions";

function Feedback({ error, done }: { error: string | null; done: string | null }) {
  return (
    <>
      {error && <p role="alert" style={{ margin: 0, color: "var(--red)" }}>{error}</p>}
      {done && <p role="status" style={{ margin: 0, color: "var(--green, #137333)" }}>{done}</p>}
    </>
  );
}

export function CompForm({ accountId, hasComp }: { accountId: string; hasComp: boolean }) {
  const router = useRouter();
  const draft = useDraft(`support-comp:${accountId}`, { planId: "builder", until: "", reason: "" });
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  return (
    <form
      className="mg-stack"
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          setError(null);
          setDone(null);
          const res = await grantCompAction(accountId, {
            planId: draft.values.planId,
            until: draft.values.until ? new Date(draft.values.until).toISOString() : undefined,
            reason: draft.values.reason,
          });
          if (res.ok) {
            draft.clear();
            draft.set("reason", "");
            draft.set("until", "");
            setDone("Saved and recorded in the customer's activity.");
            router.refresh();
          } else setError(res.error);
        });
      }}
    >
      {draft.restored && <p className="mg-faint" style={{ margin: 0 }}>Restored your unsent draft.</p>}
      <div className="mg-row" style={{ gap: 8, flexWrap: "wrap" }}>
        <div className="mg-field">
          <label htmlFor="comp-plan">Plan</label>
          <select id="comp-plan" className="mg-input" value={draft.values.planId} onChange={(e) => draft.set("planId", e.target.value)}>
            <option value="builder">Builder</option>
            <option value="agency">Agency</option>
          </select>
        </div>
        <div className="mg-field">
          <label htmlFor="comp-until">Until (optional)</label>
          <input id="comp-until" type="date" className="mg-input" value={draft.values.until} onChange={(e) => draft.set("until", e.target.value)} />
        </div>
      </div>
      <div className="mg-field">
        <label htmlFor="comp-reason">Reason (shown in the customer&apos;s activity log)</label>
        <input id="comp-reason" className="mg-input" value={draft.values.reason} onChange={(e) => draft.set("reason", e.target.value)} maxLength={500} required minLength={3} />
      </div>
      <div>
        <button className="mg-btn mg-btn-primary" type="submit" disabled={pending}>
          {pending ? "Saving…" : hasComp ? "Replace complimentary plan" : "Give complimentary plan"}
        </button>
      </div>
      <Feedback error={error} done={done} />
    </form>
  );
}

export function RevokeCompForm({ accountId }: { accountId: string }) {
  const router = useRouter();
  const draft = useDraft(`support-revoke:${accountId}`, { reason: "" });
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="mg-row"
      style={{ gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          setError(null);
          const res = await revokeCompAction(accountId, draft.values.reason);
          if (res.ok) {
            draft.clear();
            draft.set("reason", "");
            router.refresh();
          } else setError(res.error);
        });
      }}
    >
      <div className="mg-field" style={{ flex: 1 }}>
        <label htmlFor="revoke-reason">Reason for removing it</label>
        <input id="revoke-reason" className="mg-input" value={draft.values.reason} onChange={(e) => draft.set("reason", e.target.value)} maxLength={500} required minLength={3} />
      </div>
      <button className="mg-btn" type="submit" disabled={pending}>{pending ? "Removing…" : "Remove"}</button>
      {error && <p role="alert" style={{ margin: 0, color: "var(--red)", width: "100%" }}>{error}</p>}
    </form>
  );
}

export function ResumeWorkflowForm({ accountId, workflowId }: { accountId: string; workflowId: string }) {
  const router = useRouter();
  const draft = useDraft(`support-resume:${workflowId}`, { reason: "" });
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  return (
    <form
      className="mg-row"
      style={{ gap: 8, flexWrap: "wrap", alignItems: "flex-end", marginTop: 6 }}
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          setError(null);
          const res = await supportResumeWorkflowAction(accountId, workflowId, draft.values.reason);
          if (res.ok) {
            draft.clear();
            draft.set("reason", "");
            setDone("Re-queued. It runs as the customer who started it; any approval goes back to them.");
            router.refresh();
          } else setError(res.error);
        });
      }}
    >
      <input aria-label="Reason for retrying" placeholder="Reason for retrying" className="mg-input" style={{ flex: 1, minWidth: 200 }} value={draft.values.reason} onChange={(e) => draft.set("reason", e.target.value)} maxLength={500} required minLength={3} />
      <button className="mg-btn mg-btn-sm" type="submit" disabled={pending}>{pending ? "Retrying…" : "Retry failed step"}</button>
      <div style={{ width: "100%" }}><Feedback error={error} done={done} /></div>
    </form>
  );
}
