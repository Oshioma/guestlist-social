"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { clearDraft, readDraft, writeDraft } from "@/lib/draft-storage";

// Form state that survives a refresh: restored from a local draft, saved as
// you type while it differs from the saved value, cleared on submit/cancel
// (and on sign out, by ClearDraftsOnSignOut). Never use for secrets.
export function useDraft<T>(key: string, saved: T): {
  value: T;
  set: (v: T) => void;
  clear: () => void;
  restored: boolean;
  dirty: boolean;
} {
  const savedJson = JSON.stringify(saved);
  const [value, setValue] = useState<T>(saved);
  const [restored, setRestored] = useState(false);
  const loaded = useRef(false);

  useEffect(() => {
    const d = readDraft<T>(key);
    if (d !== null && JSON.stringify(d) !== savedJson) {
      setValue(d);
      setRestored(true);
    }
    loaded.current = true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  useEffect(() => {
    if (!loaded.current) return;
    if (JSON.stringify(value) === savedJson) clearDraft(key);
    else writeDraft(key, value);
  }, [key, value, savedJson]);

  const clear = useCallback(() => {
    clearDraft(key);
    setValue(JSON.parse(savedJson) as T);
    setRestored(false);
  }, [key, savedJson]);

  return { value, set: setValue, clear, restored, dirty: JSON.stringify(value) !== savedJson };
}
