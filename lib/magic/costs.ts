// Costs (Stage 8b), pure. Magic only shows figures a provider actually
// reports; everything else is a plan name or a link, never an estimate
// dressed up as a bill.
//
// Vercel's billing API returns charges as JSON Lines in the FOCUS format
// (BilledCost, ServiceName, Tags.ProjectId, …).

export type CostLine = { service: string; amount: number; currency: string; projectId: string | null; projectName: string | null };

export function parseFocusCharges(data: unknown): CostLine[] {
  const rows: unknown[] = [];
  if (typeof data === "string") {
    for (const line of data.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try {
        rows.push(JSON.parse(t));
      } catch {
        /* skip malformed lines */
      }
    }
  } else if (Array.isArray(data)) rows.push(...data);
  else if (data && typeof data === "object") rows.push(data);
  const out: CostLine[] = [];
  for (const r of rows.slice(0, 20_000)) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    const amount = Number(o.BilledCost ?? o.EffectiveCost);
    if (!Number.isFinite(amount)) continue;
    const tags = (o.Tags && typeof o.Tags === "object" ? o.Tags : {}) as Record<string, unknown>;
    out.push({
      service: String(o.ServiceName ?? o.ChargeDescription ?? "Other").slice(0, 80),
      amount,
      currency: String(o.BillingCurrency ?? "USD").slice(0, 3).toUpperCase(),
      projectId: typeof tags.ProjectId === "string" ? tags.ProjectId : null,
      projectName: typeof tags.ProjectName === "string" ? tags.ProjectName : null,
    });
  }
  return out;
}

export function summariseCharges(lines: readonly CostLine[], vercelProjectId: string): { project: number; account: number; currency: string; byService: { service: string; amount: number }[] } {
  const mine = lines.filter((l) => l.projectId === vercelProjectId);
  const by = new Map<string, number>();
  for (const l of mine) by.set(l.service, (by.get(l.service) ?? 0) + l.amount);
  const round = (n: number) => Math.round(n * 100) / 100;
  return {
    project: round(mine.reduce((s, l) => s + l.amount, 0)),
    account: round(lines.reduce((s, l) => s + l.amount, 0)),
    currency: lines[0]?.currency ?? "USD",
    byService: [...by].map(([service, amount]) => ({ service, amount: round(amount) })).filter((s) => s.amount !== 0).sort((a, b) => b.amount - a.amount).slice(0, 8),
  };
}

export function monthToDate(now = new Date()): { from: string; to: string } {
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return { from: from.toISOString(), to: now.toISOString() };
}

export type CostItem = {
  provider: "vercel" | "supabase" | "domain" | "resend" | "github";
  label: string;
  /** known = a figure the provider reported; plan = a plan name only; none = nothing shared. */
  kind: "known" | "plan" | "none";
  amount: number | null;
  currency: string | null;
  detail: string;
  link: string | null;
};

export function formatMoney(amount: number, currency = "USD"): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(amount);
  } catch {
    return `${amount.toFixed(2)} ${currency}`;
  }
}
