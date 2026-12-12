import type { Metadata } from "next";
import { headers } from "next/headers";
import { requireMagicContext } from "@/lib/magic/server/context";
import { MAGIC_COMMANDS, MAGIC_TOOLS, MAGIC_MCP_LIVE_STAGE, stageLabel } from "@/lib/magic/mcp/catalog";
import { originFromHeaders } from "@/lib/magic/mcp/http";
import { resourceUrl } from "@/lib/magic/mcp/oauth";
import { CopyButton } from "../../_components/CopyButton";
import { formatDate } from "../../_components/status";
import { TestConnection } from "./TestConnection";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Add Magic to Claude" };

// The same origin rule the OAuth server uses, so the URL shown here is exactly
// the `resource` Claude's tokens are issued for.
async function endpointUrl(): Promise<string> {
  return resourceUrl(originFromHeaders(await headers()));
}

export default async function ClaudePage() {
  const ctx = await requireMagicContext("/magic/claude");
  const endpoint = await endpointUrl();
  const live = MAGIC_MCP_LIVE_STAGE >= 2;
  const { data: grants } = await ctx.supabase
    .from("magic_mcp_grants")
    .select("id, client_name, last_used_at, created_at")
    .eq("account_id", ctx.accountId)
    .is("revoked_at", null)
    .order("created_at", { ascending: false });
  const lastUsed = (grants ?? [])
    .map((g) => g.last_used_at as string | null)
    .filter((d): d is string => !!d)
    .sort()
    .pop();
  const connected = (grants ?? []).length > 0;
  const families = Array.from(new Set(MAGIC_TOOLS.map((t) => t.family)));

  return (
    <>
      <div className="mg-page-head">
        <div>
          <h1>Add Magic Setup to Claude</h1>
          <p>Connect once, then just talk to Claude. Magic does the setup work behind the scenes.</p>
        </div>
        {!live ? (
          <span className="mg-badge warn">Switching on soon</span>
        ) : connected ? (
          <span className="mg-badge ok">Connected</span>
        ) : (
          <span className="mg-badge">Not connected yet</span>
        )}
      </div>

      {!live && (
        <div className="mg-callout amber" style={{ marginBottom: 16 }}>
          The Claude connector isn&apos;t switched on yet. It&apos;s the next part of early access. The steps below are
          what you&apos;ll do. Until then, you can set up your website here on the dashboard.
        </div>
      )}

      <div className="mg-grid-2">
        <div className="mg-stack">
          <section className="mg-panel">
            <div className="mg-panel-head">
              <h2>Connector details</h2>
            </div>
            <table className="mg-table">
              <tbody>
                <tr>
                  <td className="mg-muted" style={{ width: 160 }}>
                    Name
                  </td>
                  <td className="mg-spread">
                    <strong>Magic Setup</strong>
                    <CopyButton value="Magic Setup" />
                  </td>
                </tr>
                <tr>
                  <td className="mg-muted">Connector URL</td>
                  <td className="mg-spread">
                    <code style={{ wordBreak: "break-all" }}>{endpoint}</code>
                    <CopyButton value={endpoint} label="Copy URL" />
                  </td>
                </tr>
                <tr>
                  <td className="mg-muted">Status</td>
                  <td>
                    {!live ? (
                      <span className="mg-badge">Not available yet</span>
                    ) : connected ? (
                      <span>
                        <span className="mg-badge ok">Connected</span>{" "}
                        <span className="mg-faint">{lastUsed ? `Last used ${formatDate(lastUsed)}` : "Approved, not used yet"}</span>
                      </span>
                    ) : (
                      <span className="mg-badge">Not connected yet</span>
                    )}
                    {live && (
                      <div style={{ marginTop: 10 }}>
                        <TestConnection />
                      </div>
                    )}
                  </td>
                </tr>
              </tbody>
            </table>
          </section>

          <section className="mg-panel mg-panel-pad mg-prose">
            <h2 style={{ marginTop: 0 }}>How to add it</h2>
            <ol>
              <li>
                Open Claude (claude.ai or the desktop app) and go to <strong>Settings → Connectors</strong>.
              </li>
              <li>
                Choose <strong>Add custom connector</strong>. On a Team or Enterprise plan, an organisation owner adds it
                for everyone.
              </li>
              <li>
                Name it <strong>Magic Setup</strong> and paste the connector URL above. Leave the advanced settings empty.
              </li>
              <li>
                Click <strong>Connect</strong>. You&apos;ll be sent to Magic Setup to sign in and approve access for{" "}
                <strong>{ctx.accountName}</strong>.
              </li>
              <li>
                Back in Claude, start a new chat, turn on Magic Setup in the tools menu, and type <strong>Run Magic</strong>.
              </li>
            </ol>
            <p className="mg-faint">
              Custom connectors are available on Claude&apos;s Free (one connector), Pro, Max, Team and Enterprise plans.
              Magic never uses a shared password or key: Claude signs in as you with the official connector sign-in, and
              only sees your own websites.
            </p>
          </section>

          <section className="mg-panel mg-panel-pad mg-prose">
            <h2 style={{ marginTop: 0 }}>Troubleshooting</h2>
            <h3>“Couldn&apos;t connect” when adding the connector</h3>
            <p>Check the URL was pasted exactly, with no spaces, and that it starts with https://.</p>
            <h3>The sign-in window closes without connecting</h3>
            <p>Allow pop-ups for claude.ai, make sure you&apos;re signed in to Magic Setup in the same browser, and try again.</p>
            <h3>Claude doesn&apos;t use Magic</h3>
            <p>Make sure Magic Setup is switched on in the chat&apos;s tools menu, then say “Run Magic” or “Magic Status”.</p>
            <h3>Claude says it can&apos;t see a website</h3>
            <p>Claude only sees websites in the workspace you approved. Disconnect and reconnect to choose another.</p>
            <h3>Claude asks you to reconnect</h3>
            <p>
              Claude&apos;s access renews itself automatically. If you disconnected it in Settings, or haven&apos;t used it for 30
              days, connect again from Claude&apos;s Connectors settings.
            </p>
          </section>
        </div>

        <div className="mg-stack">
          <section className="mg-panel">
            <div className="mg-panel-head">
              <h2>Things you can say</h2>
            </div>
            <ul className="mg-list">
              {MAGIC_COMMANDS.map((c) => (
                <li key={c.phrase}>
                  <strong style={{ fontSize: 14 }}>“{c.phrase}”</strong>
                  <div className="mg-faint">{c.does}</div>
                </li>
              ))}
            </ul>
          </section>

          {ctx.mode === "advanced" && (
            <section className="mg-panel">
              <div className="mg-panel-head">
                <h2>Tools</h2>
                <span className="mg-faint">
                  {MAGIC_TOOLS.filter((t) => t.stage <= MAGIC_MCP_LIVE_STAGE).length} live of {MAGIC_TOOLS.length}
                </span>
              </div>
              <ul className="mg-list">
                {families.map((f) => (
                  <li key={f}>
                    <strong style={{ fontSize: 13 }}>{f}</strong>
                    <div className="mg-faint">
                      {MAGIC_TOOLS.filter((t) => t.family === f).map((t) => (
                        <div key={t.name}>
                          <code>{t.name}</code> {t.stage <= MAGIC_MCP_LIVE_STAGE ? "· live" : `· stage ${stageLabel(t.stage)}`}
                          {t.sensitivity === "sensitive" && " · needs approval"}
                        </div>
                      ))}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </div>
    </>
  );
}
