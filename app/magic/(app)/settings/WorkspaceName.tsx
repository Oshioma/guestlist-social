"use client";

import { useState, useTransition } from "react";
import { renameWorkspace } from "../../actions";
import { useDraft } from "../../_components/useDraft";

export function WorkspaceName({ initial, canWrite }: { initial: string; canWrite: boolean }) {
  const draft = useDraft("workspace-name", { name: initial });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();

  return (
    <form
      className="mg-row"
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          const r = await renameWorkspace(draft.values.name);
          if (r.ok) {
            draft.clear();
            setMsg({ ok: true, text: "Saved." });
          } else setMsg({ ok: false, text: r.error });
        });
      }}
    >
      <label htmlFor="ws-name" className="sr-only">
        Workspace name
      </label>
      <input
        id="ws-name"
        className="mg-input"
        style={{ maxWidth: 320 }}
        value={draft.values.name}
        maxLength={120}
        disabled={!canWrite}
        onChange={(e) => draft.set("name", e.target.value)}
      />
      <button type="submit" className="mg-btn" disabled={!canWrite || pending || !draft.values.name.trim()}>
        {pending ? "Saving…" : "Save"}
      </button>
      {msg && <span className={msg.ok ? "mg-faint" : "mg-error"}>{msg.text}</span>}
    </form>
  );
}
