import { notFound } from "next/navigation";
import { getMemberAccess } from "@/lib/auth/permissions";
import { createClient } from "@/lib/supabase/server";
import {
  SERVICES,
  SERVICE_LABEL,
  formatUsd,
  monthLabel,
  monthlyTotals,
  projectMonth,
  type CostRate,
  type FixedCost,
  type StorageRow,
  type UsageRow,
} from "@/lib/video/costs";
import { Card } from "../_components/ui";
import CostsManager from "./CostsManager";

export const dynamic = "force-dynamic";

// Monthly running costs of the video editor. Admins only: every query runs
// on the session client, and RLS (video_is_admin) returns nothing to anyone
// else — the role check here just shows them a 404 instead of an empty page.
export default async function VideoCosts() {
  const access = await getMemberAccess();
  if (access?.role !== "admin") notFound();

  const supabase = await createClient();
  const [usage, storage, rates, fixed] = await Promise.all([
    supabase.rpc("video_monthly_usage", { p_months: 12 }),
    supabase.rpc("video_storage_usage"),
    supabase.from("video_cost_rates").select("key, label, usd, unit, sort").order("sort"),
    supabase
      .from("video_fixed_costs")
      .select("id, name, monthly_usd, note, started_on, ended_on")
      .order("started_on", { ascending: true }),
  ]);
  const failed = [usage, storage, rates, fixed].find((r) => r.error);
  const usageRows = (usage.data ?? []) as UsageRow[];
  const rateRows = ((rates.data ?? []) as CostRate[]).map((r) => ({ ...r, usd: Number(r.usd) }));
  const fixedRows = ((fixed.data ?? []) as FixedCost[]).map((f) => ({ ...f, monthly_usd: Number(f.monthly_usd) }));
  const storageRows = (storage.data ?? []) as StorageRow[];

  const months = monthlyTotals(usageRows, rateRows, fixedRows, storageRows, 12);
  const now = months[0];
  const last = months[1];
  const projected = projectMonth(now);
  const shown = months.filter((m, i) => i === 0 || m.total > 0);
  const storageGb = storageRows.reduce((t, s) => t + Number(s.bytes), 0) / 1e9;
  const anyEstimated = months.some((m) => m.estimated);

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <div>
        <h1 className="text-3xl font-semibold tracking-tight">Running costs</h1>
        <p className="mt-1 text-base text-zinc-600">
          What the video editor costs to run each month: AI, processing, storage and your fixed plans. Prices are in US
          dollars and can be changed below to match your bills.
        </p>
      </div>

      {failed?.error && (
        <p className="rounded-xl bg-rose-50 px-4 py-3 text-base text-rose-700">
          Couldn&apos;t load all the figures: {failed.error.message}
        </p>
      )}

      <div className="grid gap-4 sm:grid-cols-3">
        <Card>
          <p className="text-base text-zinc-500">{monthLabel(now.month)} so far</p>
          <p className="mt-1 text-3xl font-semibold tabular-nums">{formatUsd(now.total)}</p>
        </Card>
        <Card>
          <p className="text-base text-zinc-500">Projected for {monthLabel(now.month).split(" ")[0]}</p>
          <p className="mt-1 text-3xl font-semibold tabular-nums">{formatUsd(projected)}</p>
        </Card>
        <Card>
          <p className="text-base text-zinc-500">{monthLabel(last.month)}</p>
          <p className="mt-1 text-3xl font-semibold tabular-nums">{formatUsd(last.total)}</p>
        </Card>
      </div>

      <Card className="overflow-x-auto">
        <h2 className="mb-3 text-xl font-semibold">By month</h2>
        <table className="w-full min-w-[640px] text-base">
          <thead>
            <tr className="border-b border-zinc-200 text-left text-sm text-zinc-500">
              <th className="py-2 pr-3 font-medium">Month</th>
              {SERVICES.map((s) => (
                <th key={s} className="py-2 pr-3 text-right font-medium">
                  {SERVICE_LABEL[s].split(" (")[0]}
                </th>
              ))}
              <th className="py-2 text-right font-semibold text-zinc-900">Total</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((m, i) => (
              <tr key={m.month} className="border-b border-zinc-100 last:border-0">
                <td className="py-2.5 pr-3">
                  {monthLabel(m.month)}
                  {i === 0 && <span className="ml-2 text-sm text-zinc-400">so far</span>}
                  {m.estimated && <span className="ml-2 text-sm text-amber-700">partly estimated</span>}
                </td>
                {SERVICES.map((s) => (
                  <td key={s} className="py-2.5 pr-3 text-right tabular-nums text-zinc-700">
                    {m.byService[s] ? formatUsd(m.byService[s]) : "–"}
                  </td>
                ))}
                <td className="py-2.5 text-right font-semibold tabular-nums">{formatUsd(m.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <ul className="mt-4 space-y-1 text-sm text-zinc-500">
          <li>
            Gemini, Claude and Modal are measured by the worker for every job, from when this page was added (December
            2026).
            {anyEstimated &&
              " Earlier AI use is estimated from each clip's last analysis and each project's last brief check and plan."}
          </li>
          <li>
            Modal is priced from the time jobs run. Modal also bills a little for starting up and idling between jobs, so
            its own invoice can be slightly higher.
          </li>
          <li>
            Storage is what the video buckets hold now ({storageGb.toFixed(1)} GB), so it&apos;s counted in the current
            month only.
          </li>
        </ul>
      </Card>

      <CostsManager fixed={fixedRows} rates={rateRows} />
    </div>
  );
}
