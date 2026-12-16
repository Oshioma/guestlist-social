import Link from "next/link";
import { NavLinks } from "../../../_components/NavLinks";
import { ProjectStatusBadge } from "../../../_components/status";
import { loadProjectPage } from "./load";

export default async function ProjectLayout({ children, params }: { children: React.ReactNode; params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { project, ctx } = await loadProjectPage(id);
  const base = `/magic/projects/${project.id}`;

  const tabs = [
    { href: base, label: "Overview", exact: true },
    { href: `${base}/health`, label: "Health" },
    { href: `${base}/infrastructure`, label: "Infrastructure" },
    { href: `${base}/deployments`, label: "Deployments" },
    { href: `${base}/database`, label: "Database" },
    { href: `${base}/domains`, label: "Domains" },
    { href: `${base}/email`, label: "Email" },
    { href: `${base}/security`, label: "Security" },
    { href: `${base}/backups`, label: "Backups" },
    { href: `${base}/payments`, label: "Payments" },
    { href: `${base}/costs`, label: "Costs" },
    { href: `${base}/activity`, label: "Activity" },
  ];

  return (
    <>
      <div className="mg-page-head" style={{ marginBottom: 12 }}>
        <div>
          <p className="mg-faint">
            <Link href="/magic/projects">Websites</Link> /
          </p>
          <h1 className="mg-row">
            {project.name} <ProjectStatusBadge status={project.status} />
          </h1>
          <p>
            {project.primary_domain ?? project.live_url ?? "No address yet"}
            {ctx.mode === "advanced" && <code className="mg-faint"> · {project.id}</code>}
          </p>
        </div>
        <div className="mg-row">
          {project.live_url && (
            <a href={project.live_url} target="_blank" rel="noopener noreferrer" className="mg-btn">
              Open website
            </a>
          )}
          {project.status === "onboarding" && (
            <Link href={`/magic/onboarding?project=${project.id}`} className="mg-btn mg-btn-primary">
              Continue setup
            </Link>
          )}
        </div>
      </div>
      <NavLinks links={tabs} className="mg-tabs" />
      {children}
    </>
  );
}
