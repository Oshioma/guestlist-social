import Link from "next/link";
import type { Metadata } from "next";
import { requireMagicContext } from "@/lib/magic/server/context";
import { listProjects, type Actor } from "@/lib/magic/server/projects";
import { startNewWebsite } from "../../../actions";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "New website" };

export default async function NewProjectPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const ctx = await requireMagicContext("/magic/projects/new");
  const actor: Actor = { accountId: ctx.accountId, userId: ctx.user.id, supabase: ctx.supabase, plan: ctx.plan, canWrite: ctx.canWrite, via: "user" };
  const projects = await listProjects(actor);
  const draft = projects.find((p) => p.status === "onboarding");
  const full = projects.length >= ctx.plan.maxProjects;
  const { error } = await searchParams;

  return (
    <div className="mg-wizard mg-stack">
      <h1 className="mg-question">Set up a new website</h1>
      <p className="mg-help">
        Magic asks you a few simple questions, recommends the right setup, and builds it in your own accounts. You can do
        this here or in Claude by saying <strong>“Run Magic”</strong>. Both pick up where you left off.
      </p>
      {error && <div className="mg-callout red">{error}</div>}
      {draft && (
        <div className="mg-callout">
          You already started <strong>{draft.name}</strong>.{" "}
          <Link href={`/magic/onboarding?project=${draft.id}`}>Continue it</Link>, or start another below.
        </div>
      )}
      {!ctx.canWrite ? (
        <div className="mg-callout amber">Your role on this workspace can't create websites.</div>
      ) : full ? (
        <div className="mg-callout amber">
          Your {ctx.plan.name} plan includes {ctx.plan.maxProjects} website{ctx.plan.maxProjects === 1 ? "" : "s"}.{" "}
          <Link href="/magic/billing">See plans</Link> or archive a website you no longer need.
        </div>
      ) : (
        <form action={startNewWebsite}>
          <button type="submit" className="mg-btn mg-btn-primary mg-btn-lg">
            Start a new website
          </button>
        </form>
      )}
    </div>
  );
}
