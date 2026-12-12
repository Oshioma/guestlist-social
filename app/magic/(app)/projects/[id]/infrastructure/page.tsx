import type { Metadata } from "next";
import { loadProjectPage } from "../load";
import { getProjectRows } from "@/lib/magic/server/queries";
import { getProviderInfo } from "@/lib/magic/config/providers";
import { TabSection, StageNote } from "../../../../_components/TabSection";
import { formatDate } from "../../../../_components/status";
import { githubAvailable, getProjectRepository } from "@/lib/magic/server/github";
import { repositoryName } from "@/lib/magic/templates/starter";
import { RepositoryPanel, type RepoView } from "./RepositoryPanel";
import { HostingPanel, type HostingView } from "./HostingPanel";
import { getProjectHosting, vercelAvailable } from "@/lib/magic/server/vercel";

export const dynamic = "force-dynamic";
export const maxDuration = 60;
export const metadata: Metadata = { title: "Infrastructure" };

type Resource = { provider: string; resource_type: string; external_id: string; external_name: string | null; external_url: string | null; status: string; created_at: string };
type EnvVar = { name: string; source_provider: string; destination: string; environment: string; visibility: string; status: string; last_verified_at: string | null };

export default async function InfrastructurePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { ctx, actor, project } = await loadProjectPage(id, "/infrastructure");
  const advanced = ctx.mode === "advanced";

  // GitHub state for the repository panel. Reads go through the RLS-scoped
  // session client except the live repo lookup, which is keyed to actor.accountId.
  const [{ data: conn }, { data: installs }, liveRepo, { data: vercelConns }, liveHosting] = await Promise.all([
    ctx.supabase
      .from("magic_provider_connections")
      .select("status")
      .eq("account_id", ctx.accountId)
      .eq("provider", "github")
      .in("status", ["connected", "expired", "error"])
      .limit(1)
      .maybeSingle(),
    ctx.supabase
      .from("magic_provider_installations")
      .select("target_login, target_type")
      .eq("account_id", ctx.accountId)
      .eq("provider", "github")
      .eq("status", "active"),
    getProjectRepository(actor, project.id, { live: true }).catch(() => null),
    ctx.supabase
      .from("magic_provider_connections")
      .select("id, status, external_account_name")
      .eq("account_id", ctx.accountId)
      .eq("provider", "vercel")
      .in("status", ["connected", "expired", "error"]),
    getProjectHosting(actor, project.id, { live: true }).catch(() => null),
  ]);
  const vercelAccounts = (vercelConns ?? []).filter((c) => c.status === "connected").map((c) => ({ id: String(c.id), name: String(c.external_account_name ?? "Vercel") }));
  const hostingState = !vercelAvailable()
    ? "unavailable"
    : !liveRepo || liveRepo.status !== "active"
      ? "needs_repo"
      : vercelAccounts.length
        ? "ready"
        : (vercelConns ?? []).length
          ? "broken"
          : "not_connected";
  const latest = liveHosting?.deployments?.[0];
  const hosting: HostingView | null = liveHosting
    ? {
        name: liveHosting.name,
        dashboardUrl: liveHosting.dashboardUrl,
        liveUrl: liveHosting.liveUrl,
        status: liveHosting.status,
        accountName: liveHosting.accountName,
        problem: liveHosting.problem,
        latest: latest ? { state: latest.state, target: latest.target, commitMessage: latest.commitMessage, createdAt: latest.createdAt } : null,
      }
    : null;
  const owners = (installs ?? [])
    .sort((a, b) => (a.target_type === "User" ? -1 : b.target_type === "User" ? 1 : 0))
    .map((i) => String(i.target_login ?? ""))
    .filter(Boolean);
  const githubState = !githubAvailable()
    ? "unavailable"
    : !conn
      ? "not_connected"
      : conn.status !== "connected"
        ? "broken"
        : owners.length === 0
          ? "needs_install"
          : "ready";
  const repo: RepoView | null = liveRepo
    ? {
        fullName: liveRepo.fullName,
        url: liveRepo.url,
        defaultBranch: liveRepo.defaultBranch,
        private: liveRepo.private,
        status: liveRepo.status,
        linked: liveRepo.linked,
        missing: liveRepo.missing,
        problem: liveRepo.problem,
        recentCommits: liveRepo.recentCommits,
      }
    : null;

  const [resources, envVars] = await Promise.all([
    getProjectRows<Resource>(ctx, "magic_provider_resources", project.id, "provider, resource_type, external_id, external_name, external_url, status, created_at"),
    getProjectRows<EnvVar>(ctx, "magic_environment_variables", project.id, "name, source_provider, destination, environment, visibility, status, last_verified_at", { column: "name", ascending: true }, 200),
  ]);

  return (
    <div className="mg-stack">
      <section className="mg-panel mg-panel-pad" aria-labelledby="repo-h">
        <h2 id="repo-h" style={{ fontSize: 16, marginBottom: 4 }}>
          Code (GitHub)
        </h2>
        <p className="mg-faint" style={{ marginBottom: 12 }}>
          Your website&apos;s code lives in a repository in your own GitHub account. Claude works on it there.
        </p>
        <RepositoryPanel
          projectId={project.id}
          defaultName={repositoryName(project.slug)}
          repo={repo}
          githubState={githubState}
          owners={owners}
          canWrite={ctx.canWrite}
          hasPlan={!!project.setup_plan}
        />
      </section>
      <section className="mg-panel mg-panel-pad" aria-labelledby="hosting-h">
        <h2 id="hosting-h" style={{ fontSize: 16, marginBottom: 4 }}>
          Hosting (Vercel)
        </h2>
        <p className="mg-faint" style={{ marginBottom: 12 }}>
          Vercel puts your website on the internet, in your own Vercel account.
        </p>
        <HostingPanel projectId={project.id} hosting={hosting} state={hostingState} accounts={vercelAccounts} canWrite={ctx.canWrite} />
      </section>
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
        aside={<StageNote stage="Supabase: Stage 5 · Resend: Stage 7">Each platform is switched on in turn. Magic records every resource the moment it's created, so a retry never makes a duplicate.</StageNote>}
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
