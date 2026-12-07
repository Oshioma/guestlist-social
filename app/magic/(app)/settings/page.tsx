import type { Metadata } from "next";
import { requireMagicContext } from "@/lib/magic/server/context";
import { WorkspaceName } from "./WorkspaceName";
import { DeleteWorkspace } from "./DeleteWorkspace";
import { ModeToggle } from "../../_components/ModeToggle";
import { formatDate } from "../../_components/status";
import { disconnectApp } from "../../actions";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Settings" };

export default async function SettingsPage() {
  const ctx = await requireMagicContext("/magic/settings");
  const { data: members } = await ctx.supabase
    .from("magic_memberships")
    .select("user_id, role, created_at")
    .eq("account_id", ctx.accountId)
    .order("created_at", { ascending: true });
  // RLS: a user only sees their own grants (magic_mcp_grants_own_select).
  const { data: apps } = await ctx.supabase
    .from("magic_mcp_grants")
    .select("id, client_name, redirect_host, scope, created_at, last_used_at")
    .eq("account_id", ctx.accountId)
    .is("revoked_at", null)
    .order("created_at", { ascending: false });

  return (
    <div className="mg-narrow mg-stack" style={{ maxWidth: 760 }}>
      <div className="mg-page-head">
        <div>
          <h1>Settings</h1>
          <p>Your workspace and account.</p>
        </div>
      </div>

      <section className="mg-panel">
        <div className="mg-panel-head">
          <h2>Workspace</h2>
        </div>
        <div className="mg-panel-pad mg-stack">
          <WorkspaceName initial={ctx.accountName} canWrite={ctx.canWrite} />
          <p className="mg-faint">
            Signed in as {ctx.user.email} · role: {ctx.role} · {ctx.plan.name} plan
          </p>
        </div>
      </section>

      <section className="mg-panel">
        <div className="mg-panel-head">
          <h2>Display</h2>
        </div>
        <div className="mg-panel-pad mg-spread">
          <p className="mg-muted" style={{ fontSize: 14, maxWidth: 440 }}>
            <strong>Simple</strong> shows plain-English explanations and recommended actions. <strong>Advanced</strong> adds
            technical details: resource IDs, logs and configuration.
          </p>
          <ModeToggle mode={ctx.mode} />
        </div>
      </section>

      <section className="mg-panel">
        <div className="mg-panel-head">
          <h2>Team</h2>
          <span className="mg-faint">
            {members?.length ?? 1} of {ctx.plan.maxMembers}
          </span>
        </div>
        <ul className="mg-list">
          {(members ?? []).map((m) => (
            <li key={m.user_id as string} className="mg-spread">
              <span>{m.user_id === ctx.user.id ? `You (${ctx.user.email})` : "Team member"}</span>
              <span className="mg-badge plain">{m.role as string}</span>
            </li>
          ))}
        </ul>
        <p className="mg-panel-pad mg-faint" style={{ borderTop: "1px solid var(--line)" }}>
          Inviting teammates is part of the Agency plan and arrives with billing.
        </p>
      </section>

      <section className="mg-panel">
        <div className="mg-panel-head">
          <h2>Connected apps</h2>
          <a href="/magic/claude" className="mg-faint">
            Connect Claude
          </a>
        </div>
        {(apps ?? []).length === 0 ? (
          <p className="mg-panel-pad mg-faint">
            Nothing is connected. When you add Magic Setup to Claude and approve it, it appears here.
          </p>
        ) : (
          <ul className="mg-list">
            {(apps ?? []).map((a) => {
              const claude = a.redirect_host === "claude.ai" || a.redirect_host === "claude.com";
              const name = claude ? "Claude" : `“${a.client_name as string}” (unverified app)`;
              return (
                <li key={a.id as string} className="mg-spread" style={{ gap: 12 }}>
                  <span>
                    <strong style={{ fontSize: 14 }}>{name}</strong>
                    <span className="mg-faint" style={{ display: "block" }}>
                      {(a.scope as string).includes("magic:write") ? "Can view and update your websites" : "View only"} ·
                      connected {formatDate(a.created_at as string)} ·{" "}
                      {a.last_used_at ? `last used ${formatDate(a.last_used_at as string)}` : "not used yet"}
                      {ctx.mode === "advanced" && ` · returns to ${a.redirect_host as string}`}
                    </span>
                  </span>
                  <form action={disconnectApp}>
                    <input type="hidden" name="grantId" value={a.id as string} />
                    <input type="hidden" name="clientName" value={name} />
                    <button type="submit" className="mg-btn mg-btn-sm">
                      Disconnect
                    </button>
                  </form>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="mg-panel mg-panel-pad mg-stack">
        <h2 style={{ fontSize: 15 }}>Password</h2>
        <p className="mg-faint">
          To change your password, sign out and use “Forgot your password?” on the sign-in page.
        </p>
      </section>

      {ctx.role === "owner" && (
        <section className="mg-panel" style={{ borderColor: "#f1c4bf" }}>
          <div className="mg-panel-head">
            <h2 style={{ color: "var(--red)" }}>Delete workspace</h2>
          </div>
          <div className="mg-panel-pad mg-stack">
            <p className="mg-muted" style={{ fontSize: 14 }}>
              Deletes everything Magic stores about this workspace, including its activity history and its encrypted access
              to your accounts. <strong>Your websites keep running</strong>: your GitHub repositories, Vercel projects,
              Supabase databases and domains are not deleted or changed. You can also remove Magic&apos;s access from each
              platform&apos;s own settings.
            </p>
            <DeleteWorkspace />
          </div>
        </section>
      )}
    </div>
  );
}
