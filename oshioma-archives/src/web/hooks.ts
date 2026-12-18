import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";

/** Poll an endpoint; returns [data, error, refresh]. */
export function usePoll<T>(path: string | null, intervalMs = 2000): [T | null, string | null, () => void] {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pathRef = useRef(path);
  pathRef.current = path;
  const load = useCallback(() => {
    const p = pathRef.current;
    if (!p) return;
    api<T>(p)
      .then((d) => {
        if (pathRef.current === p) {
          setData(d);
          setError(null);
        }
      })
      .catch((e: Error) => setError(e.message));
  }, []);
  useEffect(() => {
    setData(null);
    load();
    if (!intervalMs) return;
    const t = setInterval(load, intervalMs);
    return () => clearInterval(t);
  }, [path, intervalMs, load]);
  return [data, error, load];
}

/**
 * Form draft that survives a refresh (localStorage). Never use for passwords or card details —
 * this app has neither. Call clear() after a successful submit.
 */
export function useDraft<T extends object>(key: string, initial: T): [T, (patch: Partial<T>) => void, () => void, boolean] {
  const storageKey = `oa-draft:${key}`;
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      return raw ? { ...initial, ...JSON.parse(raw) } : initial;
    } catch {
      return initial;
    }
  });
  const [restored] = useState(() => !!localStorage.getItem(storageKey));
  const update = useCallback(
    (patch: Partial<T>) =>
      setValue((v) => {
        const next = { ...v, ...patch };
        try {
          localStorage.setItem(storageKey, JSON.stringify(next));
        } catch {
          /* storage full: ignore */
        }
        return next;
      }),
    [storageKey],
  );
  const initialRef = useRef(initial);
  const clear = useCallback(() => {
    localStorage.removeItem(storageKey);
    setValue(initialRef.current);
  }, [storageKey]);
  return [value, update, clear, restored];
}
