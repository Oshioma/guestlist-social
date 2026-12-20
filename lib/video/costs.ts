// Running costs of the video editor: turns the worker's measured usage
// (video_monthly_usage) into dollars with the editable rates, and adds
// storage and the fixed monthly plans. Pure functions: used by the costs page.

export type UsageRow = {
  month: string; // YYYY-MM-01
  provider: string; // gemini | claude | modal | gpu | …
  model: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  web_searches: number;
  core_hours: number;
  gib_hours: number;
  estimated: boolean;
};

export type CostRate = { key: string; label: string; usd: number; unit: string; sort: number };

export type FixedCost = {
  id: string;
  name: string;
  monthly_usd: number;
  note: string;
  started_on: string; // YYYY-MM-DD
  ended_on: string | null;
};

export type StorageRow = { bucket: string; bytes: number; files: number };

export const SERVICES = ["gemini", "claude", "modal", "storage", "fixed"] as const;
export type Service = (typeof SERVICES)[number];

export const SERVICE_LABEL: Record<Service, string> = {
  gemini: "Gemini (footage analysis)",
  claude: "Claude (planning, edits, trends)",
  modal: "Modal (processing)",
  storage: "Video storage",
  fixed: "Fixed plans",
};

export type MonthTotal = {
  month: string;
  byService: Record<Service, number>;
  total: number;
  estimated: boolean; // some figures rebuilt from history rather than measured
};

const M = 1_000_000;

function rateMap(rates: CostRate[]): Map<string, number> {
  return new Map(rates.map((r) => [r.key, Number(r.usd)]));
}

// The price for one provider/model, falling back to the provider's "*" rate.
export function rateFor(rates: Map<string, number>, provider: string, model: string, kind: string): number {
  return rates.get(`ai:${provider}:${model}:${kind}`) ?? rates.get(`ai:${provider}:*:${kind}`) ?? 0;
}

export function usageCost(row: UsageRow, rates: Map<string, number>): number {
  if (row.provider === "modal") {
    return Number(row.core_hours) * (rates.get("modal:core_hour") ?? 0) +
      Number(row.gib_hours) * (rates.get("modal:gib_hour") ?? 0);
  }
  const r = (kind: string) => rateFor(rates, row.provider, row.model, kind);
  if (row.provider === "gpu") return Number(row.requests) * r("request"); // GPU-seconds (background cut-outs)
  return (
    (Number(row.input_tokens) / M) * r("input") +
    (Number(row.output_tokens) / M) * r("output") +
    (Number(row.cache_read_tokens) / M) * r("cache_read") +
    Number(row.web_searches) * r("web_search")
  );
}

export function storageMonthlyCost(storage: StorageRow[], rates: CostRate[]): number {
  const bytes = storage.reduce((t, s) => t + Number(s.bytes), 0);
  return (bytes / 1e9) * (rateMap(rates).get("storage:gb_month") ?? 0);
}

function monthKey(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

// Whether a fixed plan applies to the month starting at `month` (YYYY-MM-01).
export function fixedApplies(f: FixedCost, month: string): boolean {
  const start = new Date(`${month}T00:00:00Z`);
  const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)); // last day
  const from = new Date(`${f.started_on}T00:00:00Z`);
  const to = f.ended_on ? new Date(`${f.ended_on}T00:00:00Z`) : null;
  return from <= end && (!to || to >= start);
}

// The last `months` months (newest first), each split by service. Storage is
// only known as it is now, so it's counted for the current month.
export function monthlyTotals(
  usage: UsageRow[],
  rates: CostRate[],
  fixed: FixedCost[],
  storage: StorageRow[],
  months = 12,
  now = new Date()
): MonthTotal[] {
  const map = rateMap(rates);
  const keys: string[] = [];
  for (let i = 0; i < months; i++) {
    keys.push(monthKey(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))));
  }
  const current = keys[0];
  const storageNow = storageMonthlyCost(storage, rates);
  return keys.map((month) => {
    const byService = Object.fromEntries(SERVICES.map((s) => [s, 0])) as Record<Service, number>;
    let estimated = false;
    for (const row of usage) {
      if (row.month.slice(0, 10) !== month) continue;
      const service: Service = row.provider === "gemini" || row.provider === "claude" || row.provider === "modal"
        ? row.provider
        : row.provider === "gpu"
          ? "modal"
          : "claude";
      byService[service] += usageCost(row, map);
      estimated ||= Boolean(row.estimated);
    }
    if (month === current) byService.storage = storageNow;
    byService.fixed = fixed.filter((f) => fixedApplies(f, month)).reduce((t, f) => t + Number(f.monthly_usd), 0);
    const total = SERVICES.reduce((t, s) => t + byService[s], 0);
    return { month, byService, total, estimated };
  });
}

// So far this month → a full-month projection from the days gone by
// (usage only; storage and fixed plans are already monthly).
export function projectMonth(m: MonthTotal, now = new Date()): number {
  const day = now.getUTCDate();
  const days = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const usage = m.byService.gemini + m.byService.claude + m.byService.modal;
  return usage * (days / Math.max(1, day)) + m.byService.storage + m.byService.fixed;
}

export function formatUsd(v: number): string {
  const abs = Math.abs(v);
  const digits = abs > 0 && abs < 1 ? 2 : abs < 100 ? 2 : 0;
  return `$${v.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export function monthLabel(month: string): string {
  return new Date(`${month.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-GB", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}
