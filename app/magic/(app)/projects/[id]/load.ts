import "server-only";
import { notFound } from "next/navigation";
import { requireMagicContext } from "@/lib/magic/server/context";
import { getProject, MagicError, type Actor } from "@/lib/magic/server/projects";

/** Load a project the viewer's account owns, or 404 (never reveal other tenants' ids). */
export async function loadProjectPage(id: string, sub = "") {
  const ctx = await requireMagicContext(`/magic/projects/${encodeURIComponent(id)}${sub}`);
  const actor: Actor = { accountId: ctx.accountId, userId: ctx.user.id, supabase: ctx.supabase, plan: ctx.plan, canWrite: ctx.canWrite, via: "user" };
  try {
    const project = await getProject(actor, id);
    return { ctx, actor, project };
  } catch (e) {
    if (e instanceof MagicError && e.code === "not_found") notFound();
    throw e;
  }
}
