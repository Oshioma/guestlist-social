import Link from "next/link";
import type { Metadata } from "next";
import { Wizard } from "./Wizard";
import { requireMagicContext } from "@/lib/magic/server/context";
import { listProjects, getProject, MagicError, type Actor, type ProjectRow } from "@/lib/magic/server/projects";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Set up a website" };

export default async function OnboardingPage({ searchParams }: { searchParams: Promise<{ project?: string }> }) {
  const ctx = await requireMagicContext("/magic/onboarding");
  const actor: Actor = { accountId: ctx.accountId, userId: ctx.user.id, supabase: ctx.supabase, plan: ctx.plan, canWrite: ctx.canWrite, via: "user" };
  const { project: projectId } = await searchParams;

  let project: ProjectRow | null = null;
  if (projectId) {
    try {
      project = await getProject(actor, projectId);
    } catch (e) {
      if (!(e instanceof MagicError)) throw e;
    }
  }
  const all = await listProjects(actor);
  if (!project) project = all.find((p) => p.status === "onboarding") ?? null;

  if (!ctx.canWrite) {
    return (
      <div className="mg-wizard mg-callout">
        You're a viewer on this workspace, so you can't start new websites. Ask the workspace owner to change your role.
      </div>
    );
  }

  // No draft to resume and the plan is full: explain instead of failing later.
  if (!project && all.length >= ctx.plan.maxProjects) {
    return (
      <div className="mg-wizard mg-stack">
        <h1 className="mg-question">You've reached your plan's website limit</h1>
        <p className="mg-help">
          Your {ctx.plan.name} plan includes {ctx.plan.maxProjects} website{ctx.plan.maxProjects === 1 ? "" : "s"}. Archive
          one you no longer need, or look at other plans.
        </p>
        <div className="mg-row">
          <Link href="/magic/projects" className="mg-btn">
            Manage websites
          </Link>
          <Link href="/magic/billing" className="mg-btn mg-btn-primary">
            See plans
          </Link>
        </div>
      </div>
    );
  }

  // A project that has already moved past onboarding can't be re-answered.
  if (project && project.status !== "onboarding" && project.status !== "planned") {
    return (
      <div className="mg-wizard mg-stack">
        <h1 className="mg-question">{project.name} is already being set up</h1>
        <Link href={`/magic/projects/${project.id}`} className="mg-btn mg-btn-primary">
          Open website
        </Link>
      </div>
    );
  }

  const initial = project
    ? {
        id: project.id,
        name: project.name,
        status: project.status,
        onboarding_step: project.onboarding_step,
        requirements: project.requirements,
        setup_plan: project.setup_plan,
        domain_workflow: project.domain_workflow,
      }
    : null;

  return <Wizard key={initial?.id ?? "new"} initial={initial} />;
}
