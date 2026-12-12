import type { Metadata } from "next";
import { loadProjectPage } from "../load";
import { StageNote } from "../../../../_components/TabSection";
import { getCosts, type CostsOverview } from "@/lib/magic/server/costs";
import { formatMoney, type CostItem } from "@/lib/magic/costs";
import { MagicError } from "@/lib/magic/server/projects";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Costs" };

const KIND: Record<CostItem["kind"], { label: string; tone: string }> = {
  known: { label: "Reported", tone: "ok" },
  plan: { label: "Plan only", tone: "info plain" },
  none: { label: "Not shared", tone: "" },
};

export default async function CostsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { actor, project } = await loadProjectPage(id, "/costs");
  let costs: CostsOverview | null = null;
  let problem: string | null = null;
  try {
    costs = await getCosts(actor, project.id);
  } catch (e) {
    problem = e instanceof MagicError ? e.message : "Couldn't load costs just now. Try again in a minute.";
  }

  return (
    <div className="mg-grid-2">
      <section className="mg-panel">
        <div className="mg-panel-head">
          <h2>Costs</h2>
          {costs && <span className="mg-faint" style={{ fontSize: 13 }}>Since {new Date(costs.period.from).toLocaleDateString(undefined, { dateStyle: "medium" })}</span>}
        </div>
        <div className="mg-panel-pad mg-stack">
          {problem && <p role="alert" style={{ margin: 0, color: "var(--red)" }}>{problem}</p>}
          {costs?.knownTotal && (
            <p style={{ margin: 0, fontSize: 18 }}>
              <strong>{formatMoney(costs.knownTotal.amount, costs.knownTotal.currency)}</strong> <span className="mg-faint" style={{ fontSize: 14 }}>on Vercel this month for this website, as Vercel reports it</span>
            </p>
          )}
          {costs?.items.map((i) => (
            <div key={i.label} style={{ borderTop: "1px solid var(--line, #eee)", paddingTop: 10 }}>
              <div className="mg-spread">
                <strong>{i.label}</strong>
                <span>
                  {i.kind === "known" && i.amount != null ? <strong style={{ marginRight: 8 }}>{formatMoney(i.amount, i.currency ?? "USD")}</strong> : null}
                  <span className={`mg-badge ${KIND[i.kind].tone}`}>{KIND[i.kind].label}</span>
                </span>
              </div>
              <p className="mg-muted" style={{ margin: "4px 0 0", fontSize: 14 }}>{i.detail}</p>
              {i.link && (
                <a href={i.link} target="_blank" rel="noreferrer" style={{ fontSize: 13 }}>
                  Open billing
                </a>
              )}
            </div>
          ))}
        </div>
      </section>
      <div className="mg-stack">
        <section className="mg-panel mg-panel-pad">
          <h3 style={{ marginTop: 0 }}>Where these numbers come from</h3>
          <ul className="mg-muted" style={{ fontSize: 14, paddingLeft: 18, margin: 0 }}>
            {(costs?.caveats ?? ["Only figures a provider reports are shown; Magic never estimates a bill."]).map((c) => (
              <li key={c}>{c}</li>
            ))}
            <li>Vercel shares billing only with a team Owner or Billing member. Supabase, Resend and GitHub don&apos;t share costs with apps, so Magic links to their billing pages.</li>
          </ul>
        </section>
        <StageNote stage="Your accounts">Every service bills you directly on your own account. Magic Setup never adds a charge to them.</StageNote>
      </div>
    </div>
  );
}
