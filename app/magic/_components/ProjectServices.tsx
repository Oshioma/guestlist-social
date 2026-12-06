import type { ProjectRow } from "@/lib/magic/server/projects";

export type ResourceLite = { project_id: string; provider: string; resource_type: string; status: string };

/** Per-service status of a website from its plan and recorded resources. */
export function serviceState(
  project: ProjectRow,
  provider: "github" | "vercel" | "supabase" | "resend",
  resources: ResourceLite[]
): { label: string; tone: "ok" | "warn" | "bad" | "" } {
  const planned = project.setup_plan?.services.find((s) => s.provider === provider);
  const mine = resources.filter((r) => r.project_id === project.id && r.provider === provider);
  if (mine.some((r) => r.status === "error")) return { label: "Problem", tone: "bad" };
  if (mine.some((r) => r.status === "active")) return { label: "Connected", tone: "ok" };
  if (mine.some((r) => r.status === "creating")) return { label: "Setting up", tone: "warn" };
  if (!planned) return { label: project.status === "onboarding" ? "Not decided" : "—", tone: "" };
  if (planned.necessity === "not_needed") return { label: "Not needed", tone: "" };
  if (planned.necessity === "optional") return { label: "Optional", tone: "" };
  return { label: "Not set up", tone: "" };
}

export function ServiceCell({ label, state }: { label: string; state: { label: string; tone: string } }) {
  return (
    <div className="mg-site-svc">
      {label}
      <br />
      <span className={`mg-badge ${state.tone}`}>{state.label}</span>
    </div>
  );
}
