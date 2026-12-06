"use client";

import { useState, useTransition } from "react";
import { testClaudeConnection, type ConnectionCheck } from "../../actions";

export function TestConnection() {
  const [checks, setChecks] = useState<ConnectionCheck[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  return (
    <div>
      <button
        type="button"
        className="mg-btn mg-btn-sm"
        disabled={pending}
        onClick={() =>
          start(async () => {
            setError(null);
            const r = await testClaudeConnection();
            if (r.ok) setChecks(r.data);
            else setError(r.error);
          })
        }
      >
        {pending ? "Testing…" : "Test connection"}
      </button>
      {error && (
        <p className="mg-faint" role="alert" style={{ marginTop: 8, color: "var(--red)" }}>
          {error}
        </p>
      )}
      {checks && (
        <ul className="mg-list" aria-live="polite" style={{ marginTop: 10 }}>
          {checks.map((c) => (
            <li key={c.label} className="mg-spread" style={{ gap: 12 }}>
              <span>
                <strong style={{ fontSize: 13 }}>{c.label}</strong>
                <span className="mg-faint" style={{ display: "block" }}>
                  {c.detail}
                </span>
              </span>
              <span className={`mg-badge ${c.ok ? "ok" : "warn"}`}>{c.ok ? "OK" : c.label === "Claude connected" ? "Waiting" : "Problem"}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
