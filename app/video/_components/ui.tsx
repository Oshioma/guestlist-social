import { PROJECT_STATUS_LABEL, type ProjectStatus } from "@/lib/video/types";

const TONE: Record<string, string> = {
  grey: "bg-zinc-100 text-zinc-700",
  blue: "bg-sky-50 text-sky-700 ring-1 ring-sky-200",
  green: "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200",
  amber: "bg-amber-50 text-amber-800 ring-1 ring-amber-200",
  red: "bg-rose-50 text-rose-700 ring-1 ring-rose-200",
};

export function Pill({ tone = "grey", children }: { tone?: keyof typeof TONE; children: React.ReactNode }) {
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium ${TONE[tone]}`}>
      {children}
    </span>
  );
}

export function ProjectStatusPill({ status }: { status: ProjectStatus }) {
  const tone =
    status === "ready" ? "green" : status === "failed" ? "red" : status === "draft" || status === "archived" ? "grey" : "blue";
  return <Pill tone={tone}>{PROJECT_STATUS_LABEL[status]}</Pill>;
}

export function Card({ className = "", children }: { className?: string; children: React.ReactNode }) {
  return <div className={`rounded-2xl border border-zinc-200 bg-white p-5 shadow-sm ${className}`}>{children}</div>;
}

export const inputCls =
  "w-full rounded-xl border border-zinc-300 bg-white px-3 py-2 text-sm outline-none transition focus:border-zinc-900 focus:ring-2 focus:ring-zinc-900/10";

export const primaryBtn =
  "inline-flex items-center justify-center gap-2 rounded-xl bg-zinc-900 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40";

export const secondaryBtn =
  "inline-flex items-center justify-center gap-2 rounded-xl border border-zinc-300 bg-white px-3 py-2 text-sm font-medium text-zinc-800 transition hover:bg-zinc-50 disabled:opacity-40";

export function Chip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`rounded-full border px-3 py-1.5 text-sm transition ${
        active ? "border-zinc-900 bg-zinc-900 text-white" : "border-zinc-300 bg-white text-zinc-700 hover:border-zinc-500"
      }`}
    >
      {children}
    </button>
  );
}
