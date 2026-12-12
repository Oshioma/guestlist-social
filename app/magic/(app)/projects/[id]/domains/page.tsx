import type { Metadata } from "next";
import { loadProjectPage } from "../load";
import { DOMAIN_WORKFLOW_COPY, type DomainWorkflow } from "@/lib/magic/domains";
import { StageNote } from "../../../../_components/TabSection";
import { getProjectDomains } from "@/lib/magic/server/domains";
import { listVercelConnections } from "@/lib/magic/server/vercel";
import { listApprovals } from "@/lib/magic/server/approvals";
import { listDnsSnapshots } from "@/lib/magic/server/dns";
import { DomainsPanel } from "./DomainsPanel";
import { DnsToolsPanel } from "./DnsToolsPanel";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Domains" };

export default async function DomainsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { ctx, actor, project } = await loadProjectPage(id, "/domains");
  const [overview, connections, approvals, snapshots] = await Promise.all([
    getProjectDomains(actor, project.id),
    listVercelConnections(ctx.accountId),
    listApprovals(actor, { projectId: project.id, status: "pending", limit: 10 }),
    listDnsSnapshots(actor, project.id, 5),
  ]);
  const workflow: DomainWorkflow = project.domain_workflow ?? "vercel_url";
  const purchase = approvals.find((a) => a.action === "vercel.buy_domain" && new Date(a.expires_at).getTime() > Date.now());

  return (
    <div className="mg-grid-2">
      <div className="mg-stack">
        <section className="mg-panel mg-panel-pad">
          <h2 style={{ marginTop: 0 }}>Domains and redirects</h2>
          <p className="mg-muted" style={{ fontSize: 14, margin: 0 }}>
            Your website&apos;s addresses. Vercel looks after your domain, its HTTPS certificate and the www redirect.
            {project.live_url ? (
              <>
                {" "}Right now it&apos;s live at <a href={project.live_url} target="_blank" rel="noreferrer">{project.live_url.replace(/^https:\/\//, "")}</a>.
              </>
            ) : null}
          </p>
        </section>
        <DomainsPanel
          projectId={project.id}
          initial={overview}
          canWrite={ctx.canWrite}
          vercelConnected={connections.some((c) => c.status === "connected")}
          pendingPurchase={purchase ? { id: purchase.id, summary: purchase.summary } : null}
        />
        <DnsToolsPanel
          projectId={project.id}
          canWrite={ctx.canWrite}
          hostingReady={overview.hostingReady}
          domains={overview.domains.map((d) => ({ hostname: d.hostname, isCanonical: d.isCanonical, redirectTo: d.redirectTo }))}
          onVercelDns={overview.domains.some((d) => d.workflow === "vercel_dns")}
          snapshots={snapshots}
        />
      </div>
      <div className="mg-stack">
        <section className="mg-panel mg-panel-pad">
          <span className="mg-badge info plain">{DOMAIN_WORKFLOW_COPY[workflow].label}</span>
          <p className="mg-muted" style={{ fontSize: 14, marginTop: 8 }}>
            {DOMAIN_WORKFLOW_COPY[workflow].plain}
          </p>
        </section>
        <section className="mg-panel mg-panel-pad">
          <h3 style={{ marginTop: 0 }}>What Magic will and won&apos;t do</h3>
          <ul className="mg-muted" style={{ fontSize: 14, paddingLeft: 18, margin: 0 }}>
            <li>Adds your domain to the website on Vercel and shows the exact records it needs.</li>
            <li>If your domain already uses Vercel&apos;s DNS, adds a missing record itself. Replacing a record that&apos;s already there always needs your approval, with a snapshot first.</li>
            <li>Never touches email (MX) records without showing you first.</li>
            <li>Before an optional move to Vercel&apos;s nameservers, snapshots your records and copies them across (with your approval). You switch the nameservers at your registrar yourself.</li>
            <li>Changing the main address, or buying a domain, always needs your approval first.</li>
          </ul>
        </section>
        <StageNote stage="Email">
          To send email from your domain, use the <a href={`/magic/projects/${project.id}/email`}>Email</a> page.
        </StageNote>
      </div>
    </div>
  );
}
