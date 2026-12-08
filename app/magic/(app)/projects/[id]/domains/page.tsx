import type { Metadata } from "next";
import { loadProjectPage } from "../load";
import { getProjectRows } from "@/lib/magic/server/queries";
import { DOMAIN_WORKFLOW_COPY, canonicalPair, type DomainWorkflow } from "@/lib/magic/domains";
import { TabSection, StageNote } from "../../../../_components/TabSection";
import { formatDate } from "../../../../_components/status";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Domains" };

type Domain = { hostname: string; is_canonical: boolean; redirect_to: string | null; workflow: string; dns_provider: string | null; verification_status: string; ssl_status: string; last_checked_at: string | null };

export default async function DomainsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { ctx, project } = await loadProjectPage(id, "/domains");
  const rows = await getProjectRows<Domain>(ctx, "magic_domains", project.id, "hostname, is_canonical, redirect_to, workflow, dns_provider, verification_status, ssl_status, last_checked_at");
  const workflow: DomainWorkflow = project.domain_workflow ?? "vercel_url";
  const pair = project.primary_domain ? canonicalPair(project.primary_domain) : null;

  return (
    <TabSection
      title="Domains and redirects"
      intro="Your website's addresses. Vercel looks after your domain, HTTPS certificate and redirects."
      rows={rows}
      advanced={ctx.mode === "advanced"}
      columns={[
        { key: "h", label: "Address", render: (r) => <strong>{r.hostname}</strong> },
        { key: "r", label: "Role", render: (r) => (r.is_canonical ? "Main address" : r.redirect_to ? `Redirects to ${r.redirect_to}` : "Extra address") },
        { key: "v", label: "Connected", render: (r) => <span className={`mg-badge ${r.verification_status === "verified" ? "ok" : r.verification_status === "misconfigured" ? "bad" : ""}`}>{r.verification_status}</span> },
        { key: "s", label: "HTTPS", render: (r) => <span className={`mg-badge ${r.ssl_status === "issued" ? "ok" : ""}`}>{r.ssl_status}</span> },
        { key: "d", label: "DNS hosted at", advanced: true, render: (r) => r.dns_provider ?? "—" },
        { key: "c", label: "Checked", advanced: true, render: (r) => formatDate(r.last_checked_at) },
      ]}
      emptyTitle="No domains connected yet"
      emptyBody={
        project.primary_domain
          ? `${project.primary_domain} will be connected during setup.`
          : "Your website will start on a free .vercel.app address. Add your own domain any time."
      }
      aside={
        <>
          <section className="mg-panel mg-panel-pad">
            <span className="mg-badge info plain">{DOMAIN_WORKFLOW_COPY[workflow].label}</span>
            <p className="mg-muted" style={{ fontSize: 14, marginTop: 8 }}>
              {DOMAIN_WORKFLOW_COPY[workflow].plain}
            </p>
            {pair?.redirectFrom && (
              <p className="mg-faint" style={{ marginTop: 8 }}>
                Planned: <strong>{pair.canonical}</strong> as the main address, with {pair.redirectFrom} redirecting to it.
              </p>
            )}
          </section>
          <StageNote stage="Domains: Stage 7">
            Before changing anything on an existing domain, Magic copies all its current records (especially email),
            shows you any conflicts, and asks for your approval. Moving to Vercel nameservers is always optional.
          </StageNote>
        </>
      }
    />
  );
}
