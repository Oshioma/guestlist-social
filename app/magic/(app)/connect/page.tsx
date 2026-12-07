import type { Metadata } from "next";
import { requireMagicContext } from "@/lib/magic/server/context";
import { getConnections } from "@/lib/magic/server/queries";
import { allProviderActivations } from "@/lib/magic/providers/registry";
import { MAGIC_PROVIDERS } from "@/lib/magic/config/providers";
import { ProviderGlyph } from "../../_components/Brand";
import { formatDate } from "../../_components/status";
import { disconnectGithubAction } from "../../actions";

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

type Installation = { external_id: string; target_type: string | null; target_login: string | null; repository_selection: string | null; status: string };

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Connections" };

export default async function ConnectPage({ searchParams }: { searchParams: Promise<{ github?: string }> }) {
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
  const flash = sp.github ? GITHUB_MESSAGES[sp.github] : undefined;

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

      {flash && (
        <div className={`mg-panel mg-panel-pad`} role="status" style={{ marginBottom: 16 }}>
          <span className={`mg-badge ${flash.tone}`} style={{ marginRight: 8 }}>
            GitHub
          </span>
          {flash.text}
        </div>
      )}

      <div className="mg-grid-2">
        <section className="mg-panel">
          {MAGIC_PROVIDERS.map((p) => {
            const conn = connections.find((c) => c.provider === p.id);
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
                  {conn && ctx.mode === "advanced" && (
                    <p className="mg-faint" style={{ marginTop: 6 }}>
                      Scopes: <code>{conn.scopes.join(", ") || "—"}</code> · verified {formatDate(conn.last_verified_at)}
                    </p>
                  )}
                </div>
                <div style={{ textAlign: "right" }}>
                  {conn?.status === "connected" ? (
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
