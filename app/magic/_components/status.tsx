// Status → badge mapping shared across Magic pages.

type Tone = "ok" | "warn" | "bad" | "info" | "";

const PROJECT_STATUS: Record<string, { label: string; tone: Tone }> = {
  onboarding: { label: "Answering questions", tone: "info" },
  planned: { label: "Ready to set up", tone: "info" },
  provisioning: { label: "Setting up", tone: "warn" },
  active: { label: "Live", tone: "ok" },
  attention: { label: "Needs attention", tone: "bad" },
  paused: { label: "Paused", tone: "" },
  archived: { label: "Archived", tone: "" },
};

export function ProjectStatusBadge({ status }: { status: string }) {
  const s = PROJECT_STATUS[status] ?? { label: status, tone: "" as Tone };
  return <span className={`mg-badge ${s.tone}`}>{s.label}</span>;
}

export function Badge({ tone = "", children }: { tone?: Tone; children: React.ReactNode }) {
  return <span className={`mg-badge ${tone}`}>{children}</span>;
}

export function NotConnected() {
  return <span className="mg-badge">Not connected</span>;
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  }) + " UTC";
}
