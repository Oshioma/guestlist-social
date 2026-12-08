"use client";

import { useState, useTransition } from "react";
import { recheckAgainstBrief } from "../../actions";
import { secondaryBtn } from "../../_components/ui";

export default function RecheckButton({ projectId, disabled }: { projectId: string; disabled?: boolean }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        className={secondaryBtn}
        disabled={pending || disabled}
        onClick={() =>
          start(async () => {
            setError(null);
            const r = await recheckAgainstBrief(projectId);
            if (!r.ok) setError(r.error);
          })
        }
      >
        {pending ? "Queuing…" : "Re-check against brief"}
      </button>
      {error && <span className="text-xs text-rose-700">{error}</span>}
    </div>
  );
}
