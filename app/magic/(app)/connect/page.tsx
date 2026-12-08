import type { Metadata } from "next";
import { requireMagicContext } from "@/lib/magic/server/context";
import { getConnections } from "@/lib/magic/server/queries";
import { allProviderActivations } from "@/lib/magic/providers/registry";
import { MAGIC_PROVIDERS } from "@/lib/magic/config/providers";
import { ProviderGlyph } from "../../_components/Brand";
import { formatDate } from "../../_components/status";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Connections" };

export default async function ConnectPage() {
  const ctx = await requireMagicContext("/magic/connect");
  const connections = await getConnections(ctx);
  const activations = allProviderActivations();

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
                  {conn && ctx.mode === "advanced" && (
                    <p className="mg-faint" style={{ marginTop: 6 }}>
                      Scopes: <code>{conn.scopes.join(", ") || "—"}</code> · verified {formatDate(conn.last_verified_at)}
                    </p>
                  )}
                </div>
                <div style={{ textAlign: "right" }}>
                  {conn?.status === "connected" ? (
                    <span className="mg-badge ok">{conn.external_account_name ?? "Connected"}</span>
                  ) : available ? (
                    <a className="mg-btn mg-btn-sm mg-btn-primary" href={`/api/magic/oauth/${p.id}/start`}>
                      Connect
                    </a>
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
