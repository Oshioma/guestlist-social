"use client";

import { useTransition } from "react";
import { setInterfaceMode } from "../actions";

/** Simple (default) vs Advanced mode: plain-English vs technical detail. */
export function ModeToggle({ mode }: { mode: "simple" | "advanced" }) {
  const [pending, start] = useTransition();
  const set = (m: "simple" | "advanced") => start(() => setInterfaceMode(m));
  return (
    <div className="mg-mode" role="group" aria-label="Interface mode" style={{ opacity: pending ? 0.6 : 1 }}>
      <button type="button" aria-pressed={mode === "simple"} onClick={() => set("simple")}>
        Simple
      </button>
      <button type="button" aria-pressed={mode === "advanced"} onClick={() => set("advanced")}>
        Advanced
      </button>
    </div>
  );
}
