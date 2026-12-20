import { test } from "node:test";
import assert from "node:assert/strict";
import {
  fixedApplies,
  monthlyTotals,
  projectMonth,
  rateFor,
  usageCost,
  type CostRate,
  type FixedCost,
  type UsageRow,
} from "../../../lib/video/costs";

const rates: CostRate[] = [
  { key: "ai:gemini:*:input", label: "", usd: 1.5, unit: "", sort: 1 },
  { key: "ai:gemini:*:output", label: "", usd: 9, unit: "", sort: 2 },
  { key: "ai:claude:*:input", label: "", usd: 4, unit: "", sort: 3 },
  { key: "ai:claude:*:output", label: "", usd: 20, unit: "", sort: 4 },
  { key: "ai:claude:claude-haiku-5-5:input", label: "", usd: 0.1, unit: "", sort: 5 },
  { key: "ai:claude:*:web_search", label: "", usd: 0.01, unit: "", sort: 6 },
  { key: "modal:core_hour", label: "", usd: 0.047, unit: "", sort: 7 },
  { key: "modal:gib_hour", label: "", usd: 0.008, unit: "", sort: 8 },
  { key: "storage:gb_month", label: "", usd: 0.021, unit: "", sort: 9 },
  { key: "ai:gpu:*:request", label: "", usd: 0.0002, unit: "", sort: 10 },
];
const map = new Map(rates.map((r) => [r.key, r.usd]));

const row = (o: Partial<UsageRow>): UsageRow => ({
  month: "2026-12-01", provider: "gemini", model: "gemini-3.5-flash", requests: 1, input_tokens: 0, output_tokens: 0,
  cache_read_tokens: 0, web_searches: 0, core_hours: 0, gib_hours: 0, estimated: false, ...o,
});

test("model price falls back to the provider's default", () => {
  assert.equal(rateFor(map, "claude", "claude-haiku-5-5", "input"), 0.1);
  assert.equal(rateFor(map, "claude", "claude-opus-5-5", "input"), 4);
  assert.equal(rateFor(map, "other", "x", "input"), 0);
});

test("usage is priced per million tokens, per search and per hour", () => {
  assert.equal(usageCost(row({ input_tokens: 2_000_000, output_tokens: 100_000 }), map), 3 + 0.9);
  assert.equal(usageCost(row({ provider: "claude", model: "claude-opus-5-5", web_searches: 10 }), map), 0.1);
  assert.equal(usageCost(row({ provider: "modal", model: "processing", core_hours: 100, gib_hours: 200 }), map), 4.7 + 1.6);
});

test("fixed plans count from their start month until stopped", () => {
  const f: FixedCost = { id: "1", name: "Supabase", monthly_usd: 25, note: "", started_on: "2026-11-15", ended_on: "2027-01-10" };
  assert.equal(fixedApplies(f, "2026-10-01"), false);
  assert.equal(fixedApplies(f, "2026-11-01"), true);
  assert.equal(fixedApplies(f, "2027-01-01"), true);
  assert.equal(fixedApplies(f, "2027-02-01"), false);
});

test("monthly totals split by service; storage only in the current month", () => {
  const now = new Date("2026-12-14T12:00:00Z");
  const usage = [
    row({ input_tokens: 1_000_000 }),
    row({ provider: "modal", model: "processing", core_hours: 10, gib_hours: 20, estimated: true }),
    row({ month: "2026-11-01", provider: "claude", model: "claude-opus-5-5", output_tokens: 1_000_000 }),
  ];
  const fixed: FixedCost[] = [{ id: "1", name: "Plan", monthly_usd: 25, note: "", started_on: "2026-11-01", ended_on: null }];
  const months = monthlyTotals(usage, rates, fixed, [{ bucket: "video-derived", bytes: 100e9, files: 1 }], 3, now);
  assert.deepEqual(months.map((m) => m.month), ["2026-12-01", "2026-11-01", "2026-10-01"]);
  const [dec, nov, oct] = months;
  assert.equal(dec.byService.gemini, 1.5);
  assert.ok(Math.abs(dec.byService.modal - 0.63) < 1e-9);
  assert.ok(Math.abs(dec.byService.storage - 2.1) < 1e-9);
  assert.equal(dec.byService.fixed, 25);
  assert.equal(dec.estimated, true);
  assert.equal(nov.byService.claude, 20);
  assert.equal(nov.byService.storage, 0);
  assert.equal(nov.total, 45);
  assert.equal(oct.total, 0);
  // 14 of 31 days gone: usage scales up, monthly items don't.
  const p = projectMonth(dec, now);
  assert.ok(Math.abs(p - ((1.5 + 0.63) * 31 / 14 + 2.1 + 25)) < 1e-9);
});

test("GPU cut-outs are priced per GPU-second and counted under Modal", () => {
  const gpu = row({ provider: "gpu", model: "l4", requests: 1000 });
  assert.ok(Math.abs(usageCost(gpu, map) - 0.2) < 1e-9);
  const [month] = monthlyTotals([gpu], rates, [], [], 1, new Date("2026-12-14T12:00:00Z"));
  assert.ok(Math.abs(month.byService.modal - 0.2) < 1e-9);
  assert.equal(month.byService.claude, 0);
});
