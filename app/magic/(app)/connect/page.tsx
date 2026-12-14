import type { Metadata } from "next";
import { requireMagicContext } from "@/lib/magic/server/context";
import { getConnections } from "@/lib/magic/server/queries";
import { allProviderActivations } from "@/lib/magic/providers/registry";
import { MAGIC_PROVIDERS } from "@/lib/magic/config/providers";
import { ProviderGlyph } from "../../_components/Brand";
import { formatDate } from "../../_components/status";
import { disconnectGithubAction, disconnectResendAction, disconnectSupabaseAction, disconnectVercelAction } from "../../actions";

const GITHUB_MESSAGES: Record<string, { tone: "ok" | "warn" | "bad"; text: string }> = {
  connected: { tone: "ok", text: "GitHub is connected." },
  installed: { tone: "ok", text: "Done. Magic now knows which GitHub accounts and repositories it can use." },
  disconnected: { tone: "ok", text: "GitHub is disconnected. Your repositories weren't changed." },
  denied: { tone: "warn", text: "You cancelled on GitHub, so nothing was connected." },
  expired: { tone: "warn", text: "That GitHub link had expired. Please press Connect again." },
  forbidden: { tone: "warn", text: "Only workspace owners and admins can connect accounts." },
  unavailable: { tone: "warn", text: "GitHub isn't switched on in Magic Setup yet." },
  slow_down: { tone: "warn", text: "Too many attempts. Please wait a few minutes." },
  error: { tone: "bad", text: "Something went wrong connecting GitHub. Please try again." },
};

const VERCEL_MESSAGES: Record<string, { tone: "ok" | "warn" | "bad"; text: string }> = {
  connected: { tone: "ok", text: "Vercel is connected." },
  disconnected: { tone: "ok", text: "Vercel is disconnected from Magic. Your websites keep running." },
  denied: { tone: "warn", text: "You cancelled on Vercel, so nothing was connected." },
  expired: { tone: "warn", text: "That Vercel link had expired. Please press Connect again." },
  start_here: { tone: "warn", text: "To connect Vercel, press Connect here in Magic, so Magic knows the installation is yours." },
  taken: { tone: "bad", text: "That Vercel installation is already connected to another Magic workspace." },
  forbidden: { tone: "warn", text: "Only workspace owners and admins can connect accounts." },
  unavailable: { tone: "warn", text: "Vercel isn't switched on in Magic Setup yet." },
  slow_down: { tone: "warn", text: "Too many attempts. Please wait a few minutes." },
  error: { tone: "bad", text: "Something went wrong connecting Vercel. Please try again." },
};

const SUPABASE_MESSAGES: Record<string, { tone: "ok" | "warn" | "bad"; text: string }> = {
  connected: { tone: "ok", text: "Supabase is connected. Magic can now set up databases in that organization, always with your approval first." },
  disconnected: { tone: "ok", text: "Supabase is disconnected from Magic. Your databases keep running." },
  denied: { tone: "warn", text: "You cancelled on Supabase, so nothing was connected." },
  expired: { tone: "warn", text: "That Supabase link had expired. Please press Connect again." },
  forbidden: { tone: "warn", text: "Only workspace owners and admins can connect accounts." },
  unavailable: { tone: "warn", text: "Supabase isn't switched on in Magic Setup yet." },
  slow_down: { tone: "warn", text: "Too many attempts. Please wait a few minutes." },
  error: { tone: "bad", text: "Something went wrong connecting Supabase. Please try again." },
};

const RESEND_MESSAGES: Record<string, { tone: "ok" | "warn" | "bad"; text: string }> = {
  connected: { tone: "ok", text: "Resend is connected. Magic can now set up email sending for your websites." },
  disconnected: { tone: "ok", text: "Resend is disconnected from Magic. Your websites keep sending email with their own keys." },
  denied: { tone: "warn", text: "You cancelled on Resend, so nothing was connected." },
  expired: { tone: "warn", text: "That Resend link had expired. Please press Connect again." },
  scope: { tone: "warn", text: "Magic needs full access to your Resend team to add domains and create sending keys. Please connect again and allow it." },
  forbidden: { tone: "warn", text: "Only workspace owners and admins can connect accounts." },
  unavailable: { tone: "warn", text: "Resend can only be connected from Magic's secure (https) address." },
  slow_down: { tone: "warn", text: "Too many attempts. Please wait a few minutes." },
  error: { tone: "bad", text: "Something went wrong connecting Resend. Please try again." },
};

type Installation = { external_id: string; target_type: string | null; target_login: string | null; repository_selection: string | null; status: string };

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Connections" };

export default async function ConnectPage({ searchParams }: { searchParams: Promise<{ github?: string; vercel?: string; supabase?: string; resend?: string }> }) {
  const ctx = await requireMagicContext("/magic/connect");
  const sp = await searchParams;
  const connections = await getConnections(ctx);
  const activations = allProviderActivations();
  // RLS-scoped (session client): only this account's installations.
  const { data: installRows } = await ctx.supabase
    .from("magic_provider_installations")
    .select("external_id, target_type, target_login, repository_selection, status")
    .eq("account_id", ctx.accountId)
    .eq("provider", "github")
    .neq("status", "deleted");
  const installations = (installRows ?? []) as Installation[];
  const flashes = [
    sp.github && GITHUB_MESSAGES[sp.github] ? { label: "GitHub", ...GITHUB_MESSAGES[sp.github] } : null,
    sp.vercel && VERCEL_MESSAGES[sp.vercel] ? { label: "Vercel", ...VERCEL_MESSAGES[sp.vercel] } : null,
    sp.supabase && SUPABASE_MESSAGES[sp.supabase] ? { label: "Supabase", ...SUPABASE_MESSAGES[sp.supabase] } : null,
    sp.resend && RESEND_MESSAGES[sp.resend] ? { label: "Resend", ...RESEND_MESSAGES[sp.resend] } : null,
  ].filter((f): f is { label: string; tone: "ok" | "warn" | "bad"; text: string } => f !== null);
  const vercelConns = connections.filter((c) => c.provider === "vercel" && c.status !== "revoked");
  const supabaseConns = connections.filter((c) => c.provider === "supabase" && c.status !== "revoked");
  const resendConn = connections.find((c) => c.provider === "resend" && c.status !== "revoked") ?? null;

  return (
    <>
      <div className="mg-page-head">
        <div>
          <h1>Connections</h1>
          <p>
            Your website lives in your own accounts. Connect each one once with a click and Magic does the rest. You can
            disconnect at any time and your website keeps running.
          </p>
        </div>
      </div>

      {flashes.map((flash) => (
        <div key={flash.label} className="mg-panel mg-panel-pad" role="status" style={{ marginBottom: 16 }}>
          <span className={`mg-badge ${flash.tone}`} style={{ marginRight: 8 }}>
            {flash.label}
          </span>
          {flash.text}
        </div>
      ))}

      <div className="mg-grid-2">
        <section className="mg-panel">
          {MAGIC_PROVIDERS.map((p) => {
            const conn =
              connections.find((c) => c.provider === p.id && c.status === "connected") ??
              connections.find((c) => c.provider === p.id && c.status !== "revoked") ??
              connections.find((c) => c.provider === p.id);
            const act = activations.find((a) => a.provider === p.id);
            const available = act?.status === "available";
            return (
              <div key={p.id} className="mg-svc" style={{ padding: "16px 20px", gridTemplateColumns: "36px 1fr auto" }}>
                <ProviderGlyph id={p.id} size={36} />
                <div>
                  <div className="mg-row" style={{ gap: 8 }}>
                    <strong>{p.name}</strong>
                    {p.tier === "optional" && <span className="mg-badge plain">Optional</span>}
                  </div>
                  <p className="mg-muted" style={{ fontSize: 14 }}>
                    {p.plainEnglish}
                  </p>
                  <ul className="mg-faint" style={{ margin: "6px 0 0", paddingLeft: 16 }}>
                    {p.magicDoes.map((d) => (
                      <li key={d}>{d}</li>
                    ))}
                  </ul>
                  <p className="mg-faint" style={{ marginTop: 6 }}>
                    <em>Cost:</em> {p.costNote}
                  </p>
                  {p.id === "github" && conn && (
                    <GithubDetails status={conn.status} installations={installations} canWrite={ctx.canWrite} />
                  )}
                  {p.id === "vercel" && vercelConns.length > 0 && <VercelDetails connections={vercelConns} canWrite={ctx.canWrite} />}
                  {p.id === "supabase" && supabaseConns.length > 0 && <SupabaseDetails connections={supabaseConns} canWrite={ctx.canWrite} />}
                  {p.id === "resend" && resendConn && <ResendDetails connection={resendConn} canWrite={ctx.canWrite} />}
                  {p.id === "stripe" && (
                    <p className="mg-faint" style={{ marginTop: 6 }}>
                      Stripe is set up per website: open a website, go to <strong>Payments</strong> and paste your keys there.
                    </p>
                  )}
                  {conn && ctx.mode === "advanced" && (
                    <p className="mg-faint" style={{ marginTop: 6 }}>
                      Scopes: <code>{conn.scopes.join(", ") || "—"}</code> · verified {formatDate(conn.last_verified_at)}
                    </p>
                  )}
                </div>
                <div style={{ textAlign: "right" }}>
                  {p.id === "stripe" ? (
                    <span className="mg-badge plain" title="Add Stripe keys on a website's Payments page">
                      Per website
                    </span>
                  ) : conn?.status === "connected" ? (
                    <span className="mg-badge ok">{conn.external_account_name ?? "Connected"}</span>
                  ) : available && ctx.canWrite ? (
                    <a className="mg-btn mg-btn-sm mg-btn-primary" href={`/api/magic/oauth/${p.id}/start`}>
                      {conn && conn.status !== "revoked" ? "Reconnect" : "Connect"}
                    </a>
                  ) : available ? (
                    <span className="mg-badge" title="Ask a workspace owner or admin to connect it">
                      Not connected
                    </span>
                  ) : (
                    <span className="mg-badge" title={`Switching on in build stage ${p.stage}`}>
                      Coming soon
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </section>

        <div className="mg-stack">
          <section className="mg-panel mg-panel-pad">
            <strong style={{ fontSize: 14 }}>Early access</strong>
            <p className="mg-faint" style={{ marginTop: 6 }}>
              Connections switch on one platform at a time, starting with GitHub, then Vercel and Supabase, then Resend.
              Until a platform shows a Connect button, nothing is connected and Magic won't pretend otherwise.
            </p>
          </section>
          <section className="mg-panel mg-panel-pad">
            <strong style={{ fontSize: 14 }}>One extra approval for automatic publishing</strong>
            <p className="mg-faint" style={{ marginTop: 6 }}>
              For your website to update every time your code changes, Vercel&apos;s own GitHub app needs permission to read
              your repository. Only you can grant this. When the time comes, Magic gives you the exact link and checks that
              it worked.
            </p>
          </section>
          <section className="mg-panel mg-panel-pad">
            <strong style={{ fontSize: 14 }}>What Magic can and can&apos;t see</strong>
            <p className="mg-faint" style={{ marginTop: 6 }}>
              Magic asks each platform only for the access it needs to set up and look after your website. Access keys are
              encrypted and never shown to Claude, to your browser, or to our team. Disconnecting removes Magic&apos;s
              access but never deletes your website, code, data or domain.
            </p>
          </section>
        </div>
      </div>
    </>
  );
}

function GithubDetails({ status, installations, canWrite }: { status: string; installations: Installation[]; canWrite: boolean }) {
  const active = installations.filter((i) => i.status === "active");
  return (
    <div style={{ marginTop: 10 }}>
      {status !== "connected" && (
        <p className="mg-faint" style={{ color: "var(--red)" }}>
          Magic&apos;s access to GitHub has stopped working. Press Reconnect to fix it.
        </p>
      )}
      {status === "connected" && (
        <>
          {active.length === 0 ? (
            <p className="mg-faint">
              <strong>One more step:</strong> install Magic Setup on your GitHub account so it can create your website&apos;s
              repository.
            </p>
          ) : (
            <ul className="mg-faint" style={{ margin: 0, paddingLeft: 16 }}>
              {installations.map((i) => (
                <li key={i.external_id}>
                  {i.target_login ?? "Account"} ({i.target_type === "Organization" ? "organisation" : "personal"}) ·{" "}
                  {i.repository_selection === "all" ? "all repositories" : "selected repositories"}
                  {i.status === "suspended" ? " · suspended" : ""}
                </li>
              ))}
            </ul>
          )}
          {canWrite && (
            <div className="mg-row" style={{ gap: 8, marginTop: 8 }}>
              <a className={`mg-btn mg-btn-sm ${active.length === 0 ? "mg-btn-primary" : ""}`} href="/api/magic/oauth/github/start?mode=install">
                {active.length === 0 ? "Finish setup on GitHub" : "Choose accounts and repositories"}
              </a>
              <form action={disconnectGithubAction}>
                <button type="submit" className="mg-btn mg-btn-sm">
                  Disconnect
                </button>
              </form>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function VercelDetails({ connections, canWrite }: { connections: { id: string; status: string; external_account_name: string | null; last_error: string | null }[]; canWrite: boolean }) {
  return (
    <div style={{ marginTop: 10 }}>
      <ul className="mg-list" style={{ margin: 0 }}>
        {connections.map((c) => (
          <li key={c.id} className="mg-spread" style={{ gap: 12 }}>
            <span>
              <strong style={{ fontSize: 13 }}>{c.external_account_name ?? "Vercel"}</strong>
              {c.status !== "connected" && (
                <span className="mg-faint" style={{ display: "block", color: "var(--red)" }}>
                  {c.last_error ?? "This connection needs attention. Press Connect to fix it."}
                </span>
              )}
            </span>
            {canWrite && (
              <form action={disconnectVercelAction}>
                <input type="hidden" name="connectionId" value={c.id} />
                <button type="submit" className="mg-btn mg-btn-sm">
                  Disconnect
                </button>
              </form>
            )}
          </li>
        ))}
      </ul>
      {canWrite && (
        <p className="mg-faint" style={{ marginTop: 8 }}>
          <a href="/api/magic/oauth/vercel/start">Add another Vercel account or team</a>. Disconnecting stops Magic using it;
          your websites keep running. To remove Magic completely, also remove it in Vercel → Settings → Integrations.
        </p>
      )}
    </div>
  );
}

function SupabaseDetails({ connections, canWrite }: { connections: { id: string; status: string; external_account_name: string | null; last_error: string | null }[]; canWrite: boolean }) {
  return (
    <div style={{ marginTop: 10 }}>
      <ul className="mg-list" style={{ margin: 0 }}>
        {connections.map((c) => (
          <li key={c.id} className="mg-spread" style={{ gap: 12 }}>
            <span>
              <strong style={{ fontSize: 13 }}>{c.external_account_name ?? "Supabase"}</strong>
              {c.status !== "connected" && (
                <span className="mg-faint" style={{ display: "block", color: "var(--red)" }}>
                  {c.last_error ?? "This connection needs attention. Press Connect to fix it."}
                </span>
              )}
            </span>
            {canWrite && (
              <form action={disconnectSupabaseAction}>
                <input type="hidden" name="connectionId" value={c.id} />
                <button type="submit" className="mg-btn mg-btn-sm">
                  Disconnect
                </button>
              </form>
            )}
          </li>
        ))}
      </ul>
      {canWrite && (
        <p className="mg-faint" style={{ marginTop: 8 }}>
          <a href="/api/magic/oauth/supabase/start">Connect another Supabase organization</a>. Each connection covers one organization.
          Disconnecting stops Magic using it; your databases keep running.
        </p>
      )}
    </div>
  );
}

function ResendDetails({ connection, canWrite }: { connection: { id: string; status: string; last_error: string | null }; canWrite: boolean }) {
  return (
    <div style={{ marginTop: 10 }}>
      {connection.status !== "connected" && (
        <p className="mg-faint" style={{ color: "var(--red)" }}>
          {connection.last_error ?? "This connection needs attention. Press Reconnect to fix it."}
        </p>
      )}
      {canWrite && (
        <form action={disconnectResendAction} className="mg-row" style={{ gap: 8, marginTop: 6 }}>
          <input type="hidden" name="connectionId" value={connection.id} />
          <button type="submit" className="mg-btn mg-btn-sm">
            Disconnect
          </button>
          <span className="mg-faint">Your websites keep sending email with their own keys.</span>
        </form>
      )}
    </div>
  );
}
