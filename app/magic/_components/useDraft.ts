"use client";

// Form-draft hook for Magic forms, built on the app-wide draft storage
// (lib/draft-storage). Drafts survive a refresh, are cleared on submit, and
// every draft is wiped on sign out. NEVER pass passwords or card details here.

import { useEffect, useState } from "react";
import { readDraft, writeDraft, clearDraft } from "@/lib/draft-storage";

export function useDraft<T extends Record<string, string>>(key: string, initial: T) {
  const [values, setValues] = useState<T>(initial);
  const [restored, setRestored] = useState(false);
  // Saving is only switched on AFTER the stored draft has been read and
  // applied. Otherwise the first save pass (with the empty initial values)
  // would wipe the very draft we're about to restore.
  const [ready, setReady] = useState(false);

  useEffect(() => {
    setReady(false);
    const saved = readDraft<T>(`magic:${key}`);
    if (saved && typeof saved === "object") {
      setValues((v) => ({ ...v, ...saved }));
      setRestored(Object.values(saved).some((x) => typeof x === "string" && x.length > 0));
    }
    setReady(true);
  }, [key]);

  useEffect(() => {
    if (!ready) return;
    const t = setTimeout(() => {
      const changed = Object.keys(values).some((k) => values[k] !== initial[k]);
      if (changed) writeDraft(`magic:${key}`, values);
      else clearDraft(`magic:${key}`);
    }, 250);
    return () => clearTimeout(t);
    // `initial` is the server's saved state; compare against it, but don't
    // re-run when a parent re-creates the object with the same contents.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, values, ready]);

  const set = (field: keyof T, value: string) => setValues((v) => ({ ...v, [field]: value }));
  const clear = () => clearDraft(`magic:${key}`);
  return { values, set, clear, restored };
}
