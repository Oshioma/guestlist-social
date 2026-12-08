import type { Metadata } from "next";
import { loadProjectPage } from "../load";
import { getProjectRows } from "@/lib/magic/server/queries";
import { getProviderInfo } from "@/lib/magic/config/providers";
import { TabSection, StageNote } from "../../../../_components/TabSection";
import { formatDate } from "../../../../_components/status";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Infrastructure" };

type Resource = { provider: string; resource_type: string; external_id: string; external_name: string | null; external_url: string | null; status: string; created_at: string };
type EnvVar = { name: string; source_provider: string; destination: string; environment: string; visibility: string; status: string; last_verified_at: string | null };

export default async function InfrastructurePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { ctx, project } = await loadProjectPage(id, "/infrastructure");
  const advanced = ctx.mode === "advanced";
  const [resources, envVars] = await Promise.all([
    getProjectRows<Resource>(ctx, "magic_provider_resources", project.id, "provider, resource_type, external_id, external_name, external_url, status, created_at"),
    getProjectRows<EnvVar>(ctx, "magic_environment_variables", project.id, "name, source_provider, destination, environment, visibility, status, last_verified_at", { column: "name", ascending: true }, 200),
  ]);

  return (
    <div className="mg-stack">
      <TabSection
        title="Connected infrastructure"
        intro="Everything Magic has created for this website, in your own accounts."
        rows={resources}
        advanced={advanced}
        columns={[
          { key: "p", label: "Platform", render: (r) => getProviderInfo(r.provider)?.name ?? r.provider },
          { key: "t", label: "What", render: (r) => r.external_name ?? r.resource_type },
          { key: "s", label: "Status", render: (r) => <span className={`mg-badge ${r.status === "active" ? "ok" : r.status === "error" ? "bad" : ""}`}>{r.status}</span> },
          { key: "id", label: "Resource ID", advanced: true, render: (r) => <code>{r.external_id}</code> },
          { key: "c", label: "Created", advanced: true, render: (r) => formatDate(r.created_at) },
        ]}
        emptyTitle="Nothing created yet"
        emptyBody="Your repository, hosting project and database appear here as Magic creates them."
        aside={<StageNote stage="GitHub: Stage 3 · Vercel: Stage 4 · Supabase: Stage 5">Each platform is switched on in turn. Magic records every resource the moment it's created, so a retry never makes a duplicate.</StageNote>}
      />
      <TabSection
        title="Settings and keys"
        intro="The settings your website needs, moved securely between your accounts. Magic lists them by name only. Secret values are never shown here, to Claude, or in logs."
        rows={envVars}
        advanced={advanced}
        columns={[
          { key: "n", label: "Name", render: (r) => <code>{r.name}</code> },
          { key: "v", label: "Type", render: (r) => (r.visibility === "secret" ? "Secret" : "Public") },
          { key: "e", label: "Environment", render: (r) => r.environment },
          { key: "s", label: "Status", render: (r) => <span className={`mg-badge ${r.status === "configured" ? "ok" : r.status === "error" ? "bad" : ""}`}>{r.status}</span> },
          { key: "src", label: "From → to", advanced: true, render: (r) => `${r.source_provider} → ${r.destination}` },
          { key: "ver", label: "Verified", advanced: true, render: (r) => formatDate(r.last_verified_at) },
        ]}
        emptyTitle="No settings yet"
        emptyBody="Added automatically during setup. You'll never need to copy and paste a key."
      />
    </div>
  );
}
