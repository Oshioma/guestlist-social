"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { clearDraft, readDraft, writeDraft } from "@/lib/draft-storage";

// Form state that survives a refresh: restored from a local draft, saved as
// you type while it differs from the saved value, cleared on submit/cancel
// (and on sign out, by ClearDraftsOnSignOut). Never use for secrets.
//
// Until the user changes something the form simply shows `saved`, so after a
// save (and the page refreshing with the new values) it follows the new saved
// values instead of snapping back to the old ones.
export function useDraft<T>(key: string, saved: T): {
  value: T;
  set: (v: T) => void;
  clear: () => void;
  restored: boolean;
  dirty: boolean;
} {
  const savedJson = JSON.stringify(saved);
  const [draft, setDraft] = useState<T | null>(null); // null = show the saved values
  const [restored, setRestored] = useState(false);
  const loaded = useRef(false);

  useEffect(() => {
    const d = readDraft<T>(key);
    if (d !== null && JSON.stringify(d) !== savedJson) {
      setDraft(d);
      setRestored(true);
    }
    loaded.current = true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const dirty = draft !== null && JSON.stringify(draft) !== savedJson;

  useEffect(() => {
    if (!loaded.current) return;
    if (dirty) writeDraft(key, draft);
    else clearDraft(key);
  }, [key, draft, dirty]);

  const clear = useCallback(() => {
    clearDraft(key);
    setDraft(null);
    setRestored(false);
  }, [key]);

  return { value: dirty ? (draft as T) : saved, set: setDraft, clear, restored, dirty };
}
