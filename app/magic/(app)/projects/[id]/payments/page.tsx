import type { Metadata } from "next";
import { loadProjectPage } from "../load";
import { getPaymentsStatus, type PaymentsStatus } from "@/lib/magic/server/payments";
import { MagicError } from "@/lib/magic/server/projects";
import { formatDate } from "../../../../_components/status";
import { StripeKeysForm } from "./StripeKeysForm";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Payments" };

export default async function PaymentsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { actor, project } = await loadProjectPage(id, "/payments");
  let status: PaymentsStatus | null = null;
  let problem: string | null = null;
  try {
    status = await getPaymentsStatus(actor, project.id);
  } catch (e) {
    problem = e instanceof MagicError ? e.message : "Couldn't load payments just now. Try again in a minute.";
  }
  const needsPayments = project.setup_plan?.services?.some((s) => s.provider === "stripe" && s.necessity === "required");

  return (
    <div className="mg-grid-2" style={{ alignItems: "start" }}>
      <section className="mg-panel">
        <div className="mg-panel-head">
          <h2>Stripe</h2>
          {status?.account ? (
            <span className={`mg-badge ${status.account.mode === "live" ? "warn" : "ok"}`}>{status.account.mode === "live" ? "Live mode" : "Test mode"}</span>
          ) : (
            <span className="mg-badge">Not set up</span>
          )}
        </div>
        <div className="mg-panel-pad mg-stack">
          {problem && <p role="alert" style={{ margin: 0, color: "var(--red)" }}>{problem}</p>}
          {status?.account && (
            <div>
              <p style={{ margin: 0 }}>
                <strong>{status.account.name ?? "Stripe account"}</strong>{" "}
                <span className="mg-faint">· {status.account.keyKind} · added {formatDate(status.account.connectedAt)}</span>
              </p>
              {status.envNames.length > 0 && (
                <p className="mg-faint" style={{ margin: "6px 0 0" }}>
                  On Vercel: {[...new Set(status.envNames.map((e) => e.name))].map((n) => <code key={n} style={{ marginRight: 6 }}>{n}</code>)}
                </p>
              )}
            </div>
          )}
          {status && !status.onVercel ? (
            <p className="mg-muted" style={{ margin: 0 }}>Put this website on Vercel first (Infrastructure tab). The keys are saved there.</p>
          ) : (
            status && <StripeKeysForm projectId={project.id} connected={status.connected} canWrite={actor.canWrite} />
          )}
        </div>
      </section>

      <div className="mg-stack">
        <section className="mg-panel mg-panel-pad">
          <strong style={{ fontSize: 14 }}>{needsPayments ? "This website takes payments" : "Only if you sell something"}</strong>
          <ol className="mg-muted" style={{ margin: "8px 0 0", paddingLeft: 18, fontSize: 14 }}>
            <li>
              Open{" "}
              <a href="https://dashboard.stripe.com/test/apikeys" target="_blank" rel="noreferrer">
                Stripe → Developers → API keys
              </a>{" "}
              (test mode first).
            </li>
            <li>Copy the <em>Publishable key</em> and the <em>Secret key</em> (or create a restricted key).</li>
            <li>Paste both here. Magic checks them with Stripe and saves them on your website&apos;s Vercel project.</li>
            <li>Redeploy the website, then try a test payment with Stripe&apos;s test card.</li>
          </ol>
        </section>
        <section className="mg-panel mg-panel-pad">
          <strong style={{ fontSize: 14 }}>Where the keys go</strong>
          <p className="mg-faint" style={{ marginTop: 6 }}>
            The secret key is saved on Vercel as a <em>sensitive</em> setting (<code>STRIPE_SECRET_KEY</code>, production and preview), which
            nobody can read back. The publishable key is meant to be public (<code>NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY</code>). Magic never
            stores either key, never shows them to Claude, and only remembers the Stripe account&apos;s name and mode.
          </p>
        </section>
        <section className="mg-panel mg-panel-pad">
          <strong style={{ fontSize: 14 }}>Live payments</strong>
          <p className="mg-faint" style={{ marginTop: 6 }}>
            Live keys charge real cards, so Magic asks you to confirm them separately. Stripe charges a fee on each payment; there&apos;s
            no monthly Stripe fee. Webhooks (for order emails and fulfilment) are set up in your website&apos;s code and Stripe&apos;s dashboard.
          </p>
        </section>
      </div>
    </div>
  );
}
