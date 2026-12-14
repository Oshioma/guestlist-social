import { test } from "node:test";
import assert from "node:assert/strict";
import { effectivePlanId, cheapestPlanWith, getMagicPlan } from "@/lib/magic/config/plans";
import {
  funnel,
  isEntitled,
  mapStripeStatus,
  overLimit,
  planForPrice,
  priceForPlan,
  revenueSummary,
  shouldApplySubscription,
  startOfMonthUtc,
  subscriptionPeriodEnd,
  totalUsage,
  usageLabel,
} from "@/lib/magic/billing-rules";
import { checkStripeKeys, describeKey } from "@/lib/magic/payments-rules";
import { billingLive, billingMissingEnv, featureEnabled, requireFeature } from "@/lib/magic/server/entitlements";
import { usageEventFor } from "@/lib/magic/server/audit";
import { MagicError } from "@/lib/magic/server/projects";
import { liveTools } from "@/lib/magic/mcp/tools";
import { MAGIC_MCP_LIVE_STAGE, MAGIC_TOOLS, stageLabel } from "@/lib/magic/mcp/catalog";
import { providerActivation } from "@/lib/magic/providers/registry";

const NOW = new Date("2026-12-14T12:00:00Z");
const future = "2027-01-14T00:00:00Z";
const past = "2026-11-01T00:00:00Z";

// Key-shaped strings are assembled at runtime so no literal looks like a credential.
const key = (prefix: string, mode: string) => `${prefix}_${mode}_${"a1B2".repeat(6)}`;

// ── Effective plan ──────────────────────────────────────────────────────────

test("effective plan: paid while entitled (incl. past_due), free once canceled", () => {
  assert.equal(effectivePlanId("free", null, NOW), "free");
  assert.equal(effectivePlanId("free", { plan_id: "builder", status: "active" }, NOW), "builder");
  assert.equal(effectivePlanId("free", { plan_id: "agency", status: "trialing" }, NOW), "agency");
  assert.equal(effectivePlanId("free", { plan_id: "builder", status: "past_due" }, NOW), "builder");
  assert.equal(effectivePlanId("free", { plan_id: "builder", status: "canceled" }, NOW), "free");
  assert.equal(effectivePlanId("free", { plan_id: "builder", status: "incomplete" }, NOW), "free");
  assert.equal(effectivePlanId(null, undefined, NOW), "free");
  assert.equal(effectivePlanId("platinum", { plan_id: "gold", status: "active" }, NOW), "free");
});

test("effective plan: complimentary plan until its end date, and the best plan wins", () => {
  assert.equal(effectivePlanId("free", { plan_id: "free", status: "canceled", comp_plan_id: "agency", comp_until: future }, NOW), "agency");
  assert.equal(effectivePlanId("free", { plan_id: "free", status: "canceled", comp_plan_id: "agency", comp_until: past }, NOW), "free");
  assert.equal(effectivePlanId("free", { comp_plan_id: "builder", comp_until: null }, NOW), "builder");
  assert.equal(effectivePlanId("free", { plan_id: "agency", status: "active", comp_plan_id: "builder" }, NOW), "agency");
  assert.equal(effectivePlanId("agency", { plan_id: "builder", status: "active" }, NOW), "agency");
});

test("upgrade target is the cheapest plan with the feature", () => {
  assert.equal(cheapestPlanWith("magic_fix")?.id, "builder");
  assert.equal(cheapestPlanWith("team_access")?.id, "agency");
  assert.equal(cheapestPlanWith("basic_setup")?.id, "free");
});

// ── Stripe mapping ──────────────────────────────────────────────────────────

test("Stripe statuses map onto the statuses Magic stores", () => {
  assert.equal(mapStripeStatus("active"), "active");
  assert.equal(mapStripeStatus("trialing"), "trialing");
  assert.equal(mapStripeStatus("past_due"), "past_due");
  assert.equal(mapStripeStatus("unpaid"), "past_due");
  assert.equal(mapStripeStatus("incomplete"), "incomplete");
  assert.equal(mapStripeStatus("incomplete_expired"), "canceled");
  assert.equal(mapStripeStatus("paused"), "canceled");
  assert.equal(mapStripeStatus("canceled"), "canceled");
  assert.equal(mapStripeStatus("something_new"), "canceled");
  assert.ok(isEntitled("past_due") && !isEntitled("canceled") && !isEntitled(null));
});

test("only Magic's own prices map to a plan; others are ignored", () => {
  const env = { MAGIC_STRIPE_PRICE_BUILDER: "price_b", MAGIC_STRIPE_PRICE_AGENCY: "price_a", STRIPE_PRICE_PRO: "price_guestlist" };
  assert.equal(planForPrice("price_b", env), "builder");
  assert.equal(planForPrice("price_a", env), "agency");
  assert.equal(planForPrice("price_guestlist", env), null);
  assert.equal(planForPrice(null, env), null);
  assert.equal(planForPrice("", {}), null);
  assert.equal(planForPrice("price_b", {}), null);
  assert.equal(priceForPlan("builder", env), "price_b");
  assert.equal(priceForPlan("free", env), null);
  assert.equal(priceForPlan("agency", {}), null);
});

test("period end reads the top-level field or the first item", () => {
  assert.equal(subscriptionPeriodEnd({ current_period_end: 1_800_000_000 }), new Date(1_800_000_000_000).toISOString());
  assert.equal(subscriptionPeriodEnd({ items: { data: [{ current_period_end: 1_700_000_000 }] } }), new Date(1_700_000_000_000).toISOString());
  assert.equal(subscriptionPeriodEnd({}), null);
});

test("an old subscription ending doesn't overwrite a newer entitled one", () => {
  assert.equal(shouldApplySubscription(null, { id: "sub_1", status: "active" }), true);
  assert.equal(shouldApplySubscription({ stripe_subscription_id: "sub_1", status: "active" }, { id: "sub_1", status: "canceled" }), true);
  assert.equal(shouldApplySubscription({ stripe_subscription_id: "sub_2", status: "active" }, { id: "sub_1", status: "canceled" }), false);
  assert.equal(shouldApplySubscription({ stripe_subscription_id: "sub_1", status: "canceled" }, { id: "sub_2", status: "active" }), true);
  assert.equal(shouldApplySubscription({ stripe_subscription_id: null, status: "active" }, { id: "sub_2", status: "active" }), true);
});

// ── Metrics ─────────────────────────────────────────────────────────────────

test("MRR counts paid entitled subscriptions only; comps aren't revenue", () => {
  const r = revenueSummary(
    [
      { plan_id: "builder", status: "active", stripe_subscription_id: "s1" },
      { plan_id: "builder", status: "past_due", stripe_subscription_id: "s2" },
      { plan_id: "agency", status: "active", stripe_subscription_id: "s3" },
      { plan_id: "agency", status: "canceled", stripe_subscription_id: "s4", canceled_at: "2026-12-01T00:00:00Z" },
      { plan_id: "free", status: "active", stripe_subscription_id: null, comp_plan_id: "agency", comp_until: future },
      { plan_id: "free", status: "active", stripe_subscription_id: null, comp_plan_id: "agency", comp_until: past },
      { plan_id: "builder", status: "canceled", stripe_subscription_id: "s5", canceled_at: "2026-10-01T00:00:00Z" },
    ],
    NOW
  );
  assert.equal(r.mrrUsd, 19 + 19 + 49);
  assert.deepEqual(r.paying, { free: 0, builder: 2, agency: 1 });
  assert.equal(r.pastDue, 1);
  assert.equal(r.comped, 1);
  assert.equal(r.canceledLast30, 1);
});

test("funnel converts stage to stage without dividing by zero", () => {
  const f = funnel({ accounts: 200, withProject: 100, planReady: 80, setupCompleted: 40, live: 30, paying: 6 });
  assert.equal(f.length, 6);
  assert.equal(f[0].ofPrevious, null);
  assert.equal(f[1].ofPrevious, 50);
  assert.equal(f[5].ofPrevious, 20);
  assert.equal(f[5].ofTop, 3);
  const empty = funnel({ accounts: 0, withProject: 0, planReady: 0, setupCompleted: 0, live: 0, paying: 0 });
  assert.ok(empty.every((s) => s.ofPrevious === null && (s.ofTop === null)));
});

test("usage totals group by event; labels are friendly; month starts in UTC", () => {
  assert.deepEqual(
    totalUsage([
      { event: "mcp:magic_list_projects", quantity: 2 },
      { event: "health.check", quantity: 1 },
      { event: "mcp:magic_list_projects", quantity: 3 },
    ]),
    [
      { event: "mcp:magic_list_projects", total: 5 },
      { event: "health.check", total: 1 },
    ]
  );
  assert.equal(usageLabel("mcp:magic_list_projects"), "Claude: list projects");
  assert.equal(usageLabel("project.created"), "Websites created");
  assert.equal(usageLabel("custom.event"), "custom.event");
  assert.equal(startOfMonthUtc(new Date("2026-12-31T23:30:00-05:00")).toISOString(), "2027-01-01T00:00:00.000Z");
});

test("over the limit: existing websites stay, new ones blocked", () => {
  assert.deepEqual(overLimit(3, "free"), { over: true, by: 2, max: 1 });
  assert.deepEqual(overLimit(5, "builder"), { over: false, by: 0, max: 5 });
  assert.deepEqual(overLimit(0, "agency"), { over: false, by: 0, max: 25 });
});

test("audited actions count as usage; failures and unknown actions don't", () => {
  assert.equal(usageEventFor("mcp.magic_list_projects"), "mcp:magic_list_projects");
  assert.equal(usageEventFor("mcp.magic_list_projects", "failure"), null);
  assert.equal(usageEventFor("project.onboarding_started"), "project.created");
  assert.equal(usageEventFor("vercel.deploy_started"), "deploy.triggered");
  assert.equal(usageEventFor("support.viewed"), null);
  assert.ok((usageEventFor("mcp." + "x".repeat(200)) ?? "").length <= 100);
});

// ── Gating ──────────────────────────────────────────────────────────────────

function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const LIVE_ENV = {
  STRIPE_SECRET_KEY: key("sk", "test"),
  MAGIC_STRIPE_WEBHOOK_SECRET: "whsec_test_unit",
  MAGIC_STRIPE_PRICE_BUILDER: "price_b",
  MAGIC_STRIPE_PRICE_AGENCY: "price_a",
};

test("features aren't gated until billing is live (nobody can upgrade yet)", () => {
  withEnv({ ...LIVE_ENV, MAGIC_STRIPE_WEBHOOK_SECRET: undefined }, () => {
    assert.equal(billingLive(), false);
    assert.deepEqual(billingMissingEnv(), ["MAGIC_STRIPE_WEBHOOK_SECRET"]);
    assert.equal(featureEnabled(getMagicPlan("free"), "magic_fix"), true);
    requireFeature({ plan: getMagicPlan("free") }, "backups");
  });
});

test("once billing is live, Free can't use paid features and gets an upgrade message", () => {
  withEnv(LIVE_ENV, () => {
    assert.equal(billingLive(), true);
    assert.equal(featureEnabled(getMagicPlan("free"), "magic_fix"), false);
    assert.equal(featureEnabled(getMagicPlan("builder"), "magic_fix"), true);
    assert.equal(featureEnabled(getMagicPlan("free"), "manual_health_checks"), true);
    assert.throws(
      () => requireFeature({ plan: getMagicPlan("free") }, "advanced_diagnostics"),
      (e: unknown) => e instanceof MagicError && e.code === "limit_reached" && /Builder plan/.test(e.message)
    );
    requireFeature({ plan: getMagicPlan("agency") }, "project_memory");
  });
});

// ── Customer Stripe keys ────────────────────────────────────────────────────

test("Stripe keys: shapes, matching modes and an explicit live confirmation", () => {
  assert.deepEqual(checkStripeKeys({ secretKey: key("sk", "test"), publishableKey: key("pk", "test"), allowLive: false }), { ok: true, mode: "test", restricted: false });
  assert.deepEqual(checkStripeKeys({ secretKey: ` ${key("rk", "test")} `, publishableKey: key("pk", "test"), allowLive: false }), { ok: true, mode: "test", restricted: true });
  const mixed = checkStripeKeys({ secretKey: key("sk", "test"), publishableKey: key("pk", "live"), allowLive: true });
  assert.ok(!mixed.ok && mixed.field === "publishableKey" && /test key and the other is live/.test(mixed.message));
  const live = checkStripeKeys({ secretKey: key("sk", "live"), publishableKey: key("pk", "live"), allowLive: false });
  assert.ok(!live.ok && live.field === "allowLive");
  assert.deepEqual(checkStripeKeys({ secretKey: key("sk", "live"), publishableKey: key("pk", "live"), allowLive: true }), { ok: true, mode: "live", restricted: false });
  const swapped = checkStripeKeys({ secretKey: key("pk", "test"), publishableKey: key("sk", "test"), allowLive: false });
  assert.ok(!swapped.ok && swapped.field === "secretKey" && /publishable key/.test(swapped.message));
  const swapped2 = checkStripeKeys({ secretKey: key("sk", "test"), publishableKey: key("sk", "test"), allowLive: false });
  assert.ok(!swapped2.ok && swapped2.field === "publishableKey");
  const junk = checkStripeKeys({ secretKey: "sk_test_<script>", publishableKey: key("pk", "test"), allowLive: false });
  assert.ok(!junk.ok);
  // Messages never echo the key back.
  for (const r of [mixed, live, swapped, swapped2, junk]) if (!r.ok) assert.ok(!r.message.includes("a1B2"));
  assert.equal(describeKey("test", true), "Restricted test key");
});

test("Stripe shows as an available, per-website integration with no operator env", () => {
  const a = providerActivation("stripe");
  assert.equal(a.status, "available");
  assert.deepEqual(a.missingEnv, []);
});

// ── MCP ─────────────────────────────────────────────────────────────────────

test("Stage 9 MCP tools are live and read-only; nothing takes keys or payment", () => {
  assert.equal(MAGIC_MCP_LIVE_STAGE, 9);
  assert.equal(stageLabel(9), "9");
  const live = new Map(liveTools().map((t) => [t.name, t]));
  for (const n of ["magic_get_billing", "magic_get_payments_status"]) {
    const tool = live.get(n);
    assert.ok(tool, n);
    assert.equal(tool.scope, "magic:read");
    assert.equal(tool.readOnly, true);
    assert.equal(MAGIC_TOOLS.find((t) => t.name === n)?.sensitivity, "read");
  }
  assert.equal(live.get("magic_get_payments_status")!.input.safeParse({ projectId: "nope" }).success, false);
  // No tool accepts a Stripe key.
  for (const t of live.values()) {
    const shape = (t.input as unknown as { shape?: Record<string, unknown> }).shape ?? {};
    assert.ok(!Object.keys(shape).some((k) => /secret|apikey|api_key|publishable/i.test(k)), t.name);
  }
});
