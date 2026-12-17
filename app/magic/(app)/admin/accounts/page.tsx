import Link from "next/link";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { requireMagicContext, isMagicPlatformAdmin } from "@/lib/magic/server/context";
import { searchAccounts } from "@/lib/magic/server/support";
import { getMagicPlan } from "@/lib/magic/config/plans";
import { formatDate } from "../../../_components/status";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Support · Accounts", robots: { index: false } };

// Platform support: find a workspace. Platform admins only (404 otherwise).
// Opening an account is logged in that account's activity.

export default async function SupportAccountsPage({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const ctx = await requireMagicContext("/magic/admin/accounts");
  if (!(await isMagicPlatformAdmin(ctx.user.id))) notFound();
  const q = ((await searchParams).q ?? "").slice(0, 100);
  const rows = await searchAccounts(ctx.user.id, q);

  return (
    <>
      <div className="mg-page-head">
        <div>
          <p className="mg-faint"><Link href="/magic/admin">Admin</Link> /</p>
          <h1>Accounts</h1>
          <p>Search by workspace name, account id, or a website&apos;s name, slug or domain. Opening an account is recorded in its activity log.</p>
        </div>
      </div>
      <form method="get" className="mg-row" style={{ gap: 8, marginBottom: 16 }}>
        <input name="q" defaultValue={q} className="mg-input" placeholder="Search accounts" aria-label="Search accounts" style={{ maxWidth: 420 }} />
        <button className="mg-btn" type="submit">Search</button>
      </form>
      <section className="mg-panel">
        {rows.length === 0 ? (
          <div className="mg-empty">{q ? "No matching accounts." : "No accounts yet."}</div>
        ) : (
          <div className="mg-table-wrap" tabIndex={0} role="region" aria-label="Scrollable table">
            <table className="mg-table">
              <thead>
                <tr><th>Workspace</th><th>Account plan</th><th>Websites</th><th>Created</th></tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td><Link href={`/magic/admin/accounts/${r.id}`}><strong>{r.name}</strong></Link></td>
                    <td>{getMagicPlan(r.plan_id).name}</td>
                    <td>{r.projects}</td>
                    <td className="mg-faint">{formatDate(r.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
