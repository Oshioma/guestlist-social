"use client";

import { useActionState } from "react";
import { deleteWorkspace } from "../../actions";

export function DeleteWorkspace() {
  const [state, action, pending] = useActionState(deleteWorkspace, null);
  return (
    <form action={action} className="mg-stack">
      {state?.error && <div className="mg-callout red">{state.error}</div>}
      <div className="mg-field">
        <label htmlFor="confirm">Type DELETE to confirm</label>
        <input id="confirm" name="confirm" className="mg-input" style={{ maxWidth: 220 }} autoComplete="off" />
      </div>
      <div>
        <button type="submit" className="mg-btn mg-btn-danger" disabled={pending}>
          {pending ? "Deleting…" : "Delete Magic workspace"}
        </button>
      </div>
    </form>
  );
}
