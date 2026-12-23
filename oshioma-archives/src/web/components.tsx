import React, { createContext, useCallback, useContext, useState } from "react";
import type { Account } from "../shared/types";

type ToastFn = (message: string, bad?: boolean) => void;
const ToastCtx = createContext<ToastFn>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toast, setToast] = useState<{ message: string; bad: boolean } | null>(null);
  const show = useCallback<ToastFn>((message, bad = false) => {
    setToast({ message, bad });
    window.setTimeout(() => setToast((t) => (t?.message === message ? null : t)), bad ? 6000 : 3000);
  }, []);
  return (
    <ToastCtx.Provider value={show}>
      {children}
      {toast && <div className={`toast ${toast.bad ? "bad" : ""}`}>{toast.message}</div>}
    </ToastCtx.Provider>
  );
}

const TONE: Record<string, string> = {
  pending: "",
  in_progress: "info",
  generation_started: "warn",
  generated: "ok",
  needs_check: "warn",
  failed: "bad",
  skipped: "",
  downloading: "info",
  downloaded: "ok",
  verifying: "info",
  verified: "ok",
  warning: "warn",
  queued: "",
  running: "info",
  done: "ok",
  cancelled: "",
};

const LABEL: Record<string, string> = {
  pending: "Pending",
  in_progress: "In progress",
  generation_started: "Generating",
  generated: "Generated",
  needs_check: "Needs check",
  failed: "Failed",
  skipped: "Skipped",
  downloading: "Downloading",
  downloaded: "Downloaded",
  verifying: "Verifying",
  verified: "Verified",
  warning: "Verified · warnings",
  queued: "Queued",
  running: "Running",
  done: "Done",
  cancelled: "Cancelled",
};

export function Chip({ status, label }: { status: string; label?: string }) {
  return <span className={`chip ${TONE[status] ?? ""}`}>{label ?? LABEL[status] ?? status}</span>;
}

export function QuotaBar({ a }: { a: Account }) {
  if (a.quotaState === "unlimited") return <span className="sub">Unlimited</span>;
  if (a.quotaState === "unknown" || !a.diskQuotaBytes) return <span className="sub">—</span>;
  const pct = Math.min(100, ((a.diskUsedBytes ?? 0) / a.diskQuotaBytes) * 100);
  const cls = a.quotaState === "over" ? "bad" : a.quotaState === "near" ? "warn" : "ok";
  return (
    <div className="quota" title={`${pct.toFixed(0)}% of quota`}>
      <div className="progress thin">
        <span className={cls} style={{ width: `${pct}%` }} />
      </div>
      <span className="sub">{pct.toFixed(0)}%</span>
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="empty">
      <h3>{title}</h3>
      {children}
    </div>
  );
}

export function time(iso: string) {
  const d = new Date(iso);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : d.toLocaleDateString([], { month: "short", day: "numeric" });
}
