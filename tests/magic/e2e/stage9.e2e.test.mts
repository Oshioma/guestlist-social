// Stage 9 service e2e: Magic billing (Checkout, portal, signed webhook with
// idempotency, re-read from Stripe, Magic-only prices, spoof resistance),
// feature gating + block-new-keep-existing, usage, admin metrics, audited
// support tools, and customer Stripe keys onto Vercel — against the throwaway
// Postgres (fake-postgrest) and in-process fakes of Stripe and Vercel.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";

process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-role";
process.env.MAGIC_ENCRYPTION_KEY = randomBytes(32).toString("base64");
process.env.MAGIC_VERCEL_INTEGRATION_SLUG = "magic-setup";
process.env.MAGIC_VERCEL_CLIENT_ID = "oac_test";
process.env.MAGIC_VERCEL_CLIENT_SECRET = "vercel-client-secret";
process.env.MAGIC_RESEND_DISABLED = "1";
delete process.env.STRIPE_SECRET_KEY;
delete process.env.MAGIC_STRIPE_WEBHOOK_SECRET;

const DB = process.env.MAGIC_TEST_DB_URL!;
const sql = (s: string) => execFileSync("psql", [DB, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-c", s]).toString().trim();

const key = (prefix: string, mode: string, fill = "a1B2") => `${prefix}_${mode}_${fill.repeat(6)}`;
const PLATFORM_KEY = key("sk", "test", "pLat");
const WHSEC = "whsec_" + "e2e".repeat(8);
const CUSTOMER_SK = key("sk", "test", "kAte");
const CUSTOMER_PK = key("pk", "test", "kAte");
const BAD_SK = key("sk", "test", "bAdd");

type Sub = { id: string; object: "subscription"; status: string; customer: string; metadata: Record<string, string>; cancel_at_period_end: boolean; canceled_at: number | null; items: { object: "list"; data: { price: { id: string }; current_period_end: number }[] } };
const sub = (id: string, status: string, price: string, customer: string, metadata: Record<string, string> = {}): Sub => ({
  id,
  object: "subscription",
  status,
  customer,
  metadata,
  cancel_at_period_end: false,
  canceled_at: status === "canceled" ? Math.floor(Date.now() / 1000) : null,
  items: { object: "list", data: [{ price: { id: price }, current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400 }] },
});

const S = {
  customers: [] as { body: URLSearchParams; idem: string | null }[],
  sessions: [] as URLSearchParams[],
  portals: [] as URLSearchParams[],
  subs: new Map<string, Sub>(),
  subReads: [] as string[],
  envs: [{ key: "STRIPE_SECRET_KEY", type: "encrypted", target: ["production"] }] as { key: string; type: string; target: string[] }[],
  envPosts: [] as unknown[],
  accountCalls: [] as string[],
  vercelCalls: [] as string[],
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = input instanceof Request ? input : null;
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const method = (init?.method ?? req?.method ?? "GET").toUpperCase();
  const headers = new Headers(init?.headers ?? req?.headers);
  const rawBody = init?.body ? String(init.body) : "";
  if (url.hostname === "api.stripe.com") {
    const auth = headers.get("authorization") ?? "";
    if (url.pathname === "/v1/account") {
      S.accountCalls.push(auth.slice(0, 14));
      if (auth === `Bearer ${CUSTOMER_SK}`) return json(200, { id: "acct_kate123", object: "account", settings: { dashboard: { display_name: "Kate Shop" } } });
      return json(401, { error: { type: "invalid_request_error", message: "Invalid API Key provided" } });
    }
    assert.equal(auth, `Bearer ${PLATFORM_KEY}`, "platform calls use the platform key");
    const form = new URLSearchParams(rawBody);
    if (url.pathname === "/v1/customers" && method === "POST") {
      S.customers.push({ body: form, idem: headers.get("idempotency-key") });
      return json(200, { id: "cus_kate", object: "customer" });
    }
    if (url.pathname === "/v1/checkout/sessions" && method === "POST") {
      S.sessions.push(form);
      return json(200, { id: "cs_test_1", object: "checkout.session", url: "https://checkout.stripe.com/c/pay/cs_test_1" });
    }
    if (url.pathname === "/v1/billing_portal/sessions" && method === "POST") {
      S.portals.push(form);
      return json(200, { id: "bps_1", object: "billing_portal.session", url: "https://billing.stripe.com/p/session/test_1" });
    }
    const m = /^\/v1\/subscriptions\/(sub_\w+)$/.exec(url.pathname);
    if (m && method === "GET") {
      S.subReads.push(m[1]);
      const s = S.subs.get(m[1]);
      return s ? json(200, s) : json(404, { error: { type: "invalid_request_error", message: "No such subscription" } });
    }
    return json(404, { error: { type: "invalid_request_error", message: `fake stripe ${method} ${url.pathname}` } });
  }
  if (url.hostname === "api.vercel.com") {
    S.vercelCalls.push(`${method} ${url.pathname}`);
    if (url.pathname === "/v2/oauth/access_token") return json(200, { access_token: `vca_${"x".repeat(24)}`, token_type: "Bearer", expires_in: 3600, team_id: "team_1" });
    if (url.pathname === "/v10/projects/prj_k/env" && method === "GET") return json(200, { envs: S.envs });
    if (url.pathname === "/v10/projects/prj_k/env" && method === "POST") {
      assert.equal(url.searchParams.get("upsert"), "true");
      S.envPosts.push(JSON.parse(rawBody));
      return json(201, { created: [] });
    }
    return json(404, { error: { code: "not_found", message: `fake vercel ${method} ${url.pathname}` } });
  }
  return realFetch(input, init);
}) as typeof fetch;

const Stripe = (await import("stripe")).default;
const signer = new Stripe(PLATFORM_KEY, { httpClient: Stripe.createFetchHttpClient() });
const billing = await import("@/lib/magic/server/billing");
const ent = await import("@/lib/magic/server/entitlements");
const support = await import("@/lib/magic/server/support");
const payments = await import("@/lib/magic/server/payments");
const usage = await import("@/lib/magic/server/usage");
const metrics = await import("@/lib/magic/server/admin-metrics");
const projects = await import("@/lib/magic/server/projects");
const health = await import("@/lib/magic/server/health");
const backups = await import("@/lib/magic/server/backups");
const { audit } = await import("@/lib/magic/server/audit");
const webhook = async (req: Request) => { const r = await billing.handleWebhookRequest(req); return new Response(JSON.stringify(r.body), { status: r.status }); };
const { createAdminClient } = await import("@/lib/supabase/admin");
const { getMagicPlan } = await import("@/lib/magic/config/plans");
const { MagicError } = projects;

const OWNER = "00000000-0000-0000-0000-0000000009a1";
const MEMBER = "00000000-0000-0000-0000-0000000009a2";
const OTHER = "00000000-0000-0000-0000-0000000009b1";
const STAFF = "00000000-0000-0000-0000-0000000009c1";
let acctA = "", acctB = "", pA = "", pB = "", wfId = "";
const ORIGIN = "https://magic.test";

const owner = () => ({ accountId: acctA, userId: OWNER, email: "owner@s9.test", role: "owner" as const });
const actor = (accountId: string, userId: string, planId = "free", via: "user" | "claude" | "system" = "user", canWrite = true) => ({
  accountId,
  userId,
  supabase: createAdminClient(),
  plan: getMagicPlan(planId),
  canWrite,
  via,
});
const planOf = async (accountId: string) => (await ent.loadAccountPlan(createAdminClient(), accountId)).id;

let evtN = 0;
async function deliver(type: string, object: Record<string, unknown>, opts: { id?: string; secret?: string; signature?: string | null } = {}) {
  const id = opts.id ?? `evt_s9_${++evtN}`;
  const payload = JSON.stringify({ id, object: "event", type, created: Math.floor(Date.now() / 1000), data: { object }, api_version: "2025-01-01", livemode: false });
  const signature = opts.signature === undefined ? signer.webhooks.generateTestHeaderString({ payload, secret: opts.secret ?? WHSEC }) : opts.signature;
  const h = new Headers({ "content-type": "application/json" });
  if (signature) h.set("stripe-signature", signature);
  const res = await webhook(new Request(`${ORIGIN}/api/magic/stripe/webhook`, { method: "POST", headers: h, body: payload }));
  return { status: res.status, body: (await res.json()) as { result?: string; error?: string }, id };
}

const liveEnv = () => {
  process.env.STRIPE_SECRET_KEY = PLATFORM_KEY;
  process.env.MAGIC_STRIPE_WEBHOOK_SECRET = WHSEC;
  process.env.MAGIC_STRIPE_PRICE_BUILDER = "price_magic_builder";
  process.env.MAGIC_STRIPE_PRICE_AGENCY = "price_magic_agency";
};

test("seed: two workspaces; A has an owner and a read-only member, a website on Vercel", async () => {
  sql(`insert into auth.users (id, email) values ('${OWNER}', 'owner@s9.test'), ('${MEMBER}', 'member@s9.test'), ('${OTHER}', 'other@s9.test'), ('${STAFF}', 'staff@s9.test') on conflict do nothing`);
  acctA = sql(`select public.magic_ensure_account('${OWNER}', 'Kate Co')`);
  acctB = sql(`select public.magic_ensure_account('${OTHER}', 'Bo Co')`);
  sql(`insert into public.magic_memberships (account_id, user_id, role) values ('${acctA}', '${MEMBER}', 'member')`);
  const vconn = sql(`insert into public.magic_provider_connections (account_id, provider, status, external_account_id, external_account_name, metadata, connected_at) values ('${acctA}', 'vercel', 'connected', 'icfg_s9', 'Kate', '{"team_id":"team_1","kind":"team"}', now()) returning id`);
  pA = sql(`insert into public.magic_projects (account_id, name, slug, status, live_url) values ('${acctA}', 'Kate Shop', 'kate-shop', 'active', 'https://kate-shop.vercel.app') returning id`);
  sql(`insert into public.magic_provider_resources (account_id, project_id, connection_id, provider, resource_type, external_id, external_name, status, metadata) values ('${acctA}', '${pA}', '${vconn}', 'vercel', 'project', 'prj_k', 'kate-shop', 'active', '{}')`);
  pB = sql(`insert into public.magic_projects (account_id, name, slug, status) values ('${acctB}', 'Bo', 'bo-s9', 'active') returning id`);
});

test("billing not configured: checkout refused, nothing gated, no Stripe call", async () => {
  assert.equal(ent.billingLive(), false);
  await assert.rejects(billing.startCheckout(owner(), "Kate Co", "builder", ORIGIN), /Paid plans aren't open yet|Billing isn't switched on/);
  ent.requireFeature({ plan: getMagicPlan("free") }, "magic_fix");
  assert.equal(S.customers.length + S.sessions.length, 0);
  const res = await deliver("customer.subscription.updated", { id: "sub_x" });
  assert.equal(res.status, 503, "webhook says not configured");
});

test("checkout: owner only; customer created once (idempotent), Magic price + metadata, URLs back to /magic/billing", async () => {
  liveEnv();
  assert.equal(ent.billingLive(), true);
  await assert.rejects(billing.startCheckout({ ...owner(), userId: MEMBER, role: "member" }, "Kate Co", "builder", ORIGIN), (e: unknown) => e instanceof MagicError && e.code === "forbidden");
  await assert.rejects(billing.startCheckout(owner(), "Kate Co", "free", ORIGIN), /Builder or Agency/);
  await assert.rejects(billing.startCheckout(owner(), "Kate Co", "platinum", ORIGIN), /Builder or Agency/);
  assert.equal(S.customers.length, 0);

  const out = await billing.startCheckout(owner(), "Kate Co", "builder", ORIGIN);
  assert.deepEqual(out, { url: "https://checkout.stripe.com/c/pay/cs_test_1", kind: "checkout" });
  assert.equal(S.customers.length, 1);
  assert.equal(S.customers[0].idem, `magic-customer-${acctA}`);
  assert.equal(S.customers[0].body.get("metadata[magic_account_id]"), acctA);
  const s = S.sessions[0];
  assert.equal(s.get("mode"), "subscription");
  assert.equal(s.get("customer"), "cus_kate");
  assert.equal(s.get("line_items[0][price]"), "price_magic_builder");
  assert.equal(s.get("client_reference_id"), acctA);
  assert.equal(s.get("subscription_data[metadata][magic_account_id]"), acctA);
  assert.equal(s.get("subscription_data[metadata][magic_plan]"), "builder");
  assert.equal(s.get("success_url"), `${ORIGIN}/magic/billing?checkout=success`);
  assert.equal(s.get("cancel_url"), `${ORIGIN}/magic/billing?checkout=canceled`);
  assert.equal(sql(`select plan_id || '/' || stripe_customer_id from public.magic_subscriptions where account_id = '${acctA}'`), "free/cus_kate", "customer saved, still Free until Stripe confirms");
  assert.equal(await planOf(acctA), "free");

  await billing.startCheckout(owner(), "Kate Co", "agency", ORIGIN);
  assert.equal(S.customers.length, 1, "customer reused");
  assert.equal(S.sessions[1].get("line_items[0][price]"), "price_magic_agency");
});

test("webhook: missing or bad signature rejected; nothing processed", async () => {
  assert.equal((await deliver("customer.subscription.updated", { id: "sub_1" }, { signature: null })).status, 400);
  assert.equal((await deliver("customer.subscription.updated", { id: "sub_1" }, { secret: ["whsec", "wrong", "secret", "value"].join("_") })).status, 400);
  assert.equal(S.subReads.length, 0);
  assert.equal(sql(`select count(*) from public.magic_webhook_events where provider = 'stripe_magic'`), "0");
});

test("webhook: checkout completed → plan from Stripe's own record; redelivery is a no-op", async () => {
  S.subs.set("sub_1", sub("sub_1", "active", "price_magic_builder", "cus_kate", { magic_account_id: acctA, magic_plan: "builder" }));
  const r = await deliver("checkout.session.completed", { id: "cs_test_1", object: "checkout.session", mode: "subscription", subscription: "sub_1", customer: "cus_kate", client_reference_id: acctA, metadata: { magic_account_id: acctA } }, { id: "evt_checkout_1" });
  assert.equal(r.status, 200);
  assert.equal(r.body.result, "processed");
  assert.deepEqual(S.subReads, ["sub_1"]);
  assert.equal(sql(`select plan_id || '/' || status || '/' || stripe_subscription_id || '/' || stripe_price_id || '/' || (current_period_end is not null) from public.magic_subscriptions where account_id = '${acctA}'`), "builder/active/sub_1/price_magic_builder/true");
  assert.equal(await planOf(acctA), "builder");
  const audits = sql(`select count(*) from public.magic_operation_logs where account_id = '${acctA}' and action = 'billing.subscription_updated'`);
  assert.equal(audits, "1");

  const again = await deliver("checkout.session.completed", { id: "cs_test_1", object: "checkout.session", mode: "subscription", subscription: "sub_1", metadata: { magic_account_id: acctA } }, { id: "evt_checkout_1" });
  assert.equal(again.body.result, "duplicate");
  assert.equal(S.subReads.length, 1, "no second Stripe read");
  assert.equal(sql(`select count(*) from public.magic_operation_logs where account_id = '${acctA}' and action = 'billing.subscription_updated'`), "1");
  assert.equal(sql(`select status from public.magic_webhook_events where provider = 'stripe_magic' and event_id = 'evt_checkout_1'`), "processed");
});

test("webhook: Guestlist's own subscriptions and spoofed metadata are ignored", async () => {
  S.subs.set("sub_gl", sub("sub_gl", "active", "price_guestlist_pro", "cus_guestlist_team", { teamId: "t1" }));
  const gl = await deliver("customer.subscription.created", { id: "sub_gl" });
  assert.equal(gl.body.result, "ignored", "not a Magic price");

  // A Magic price on a customer Magic doesn't know, claiming to be workspace B.
  S.subs.set("sub_spoof", sub("sub_spoof", "active", "price_magic_agency", "cus_stranger", { magic_account_id: acctB }));
  assert.equal((await deliver("customer.subscription.created", { id: "sub_spoof" })).body.result, "ignored");
  // A's customer, but metadata pointing at B.
  S.subs.set("sub_cross", sub("sub_cross", "active", "price_magic_agency", "cus_kate", { magic_account_id: acctB }));
  assert.equal((await deliver("customer.subscription.created", { id: "sub_cross" })).body.result, "ignored");
  assert.equal(await planOf(acctB), "free");
  assert.equal(await planOf(acctA), "builder");
  assert.equal(sql(`select stripe_subscription_id from public.magic_subscriptions where account_id = '${acctA}'`), "sub_1");
});

test("webhook: the event body isn't trusted (out-of-order events use Stripe's latest state)", async () => {
  const r = await deliver("customer.subscription.updated", { id: "sub_1", status: "canceled" });
  assert.equal(r.body.result, "processed");
  assert.equal(sql(`select status from public.magic_subscriptions where account_id = '${acctA}'`), "active", "Stripe says it's still active");
});

test("paying owner goes to the portal (no second subscription); members can't open billing", async () => {
  const out = await billing.startCheckout(owner(), "Kate Co", "agency", ORIGIN);
  assert.equal(out.kind, "portal");
  assert.equal(S.sessions.length, 2, "no new checkout session");
  assert.equal(S.portals.at(-1)!.get("customer"), "cus_kate");
  assert.equal(S.portals.at(-1)!.get("return_url"), `${ORIGIN}/magic/billing`);
  await assert.rejects(billing.openPortal({ ...owner(), userId: MEMBER, role: "member" }, ORIGIN), (e: unknown) => e instanceof MagicError && e.code === "forbidden");
  await assert.rejects(billing.openPortal({ accountId: acctB, userId: OTHER, email: null, role: "owner" }, ORIGIN), /no billing account yet/);
});

test("payment failure is recorded on the account; past_due keeps the plan", async () => {
  const r = await deliver("invoice.payment_failed", { id: "in_1", object: "invoice", customer: "cus_kate", attempt_count: 1 });
  assert.equal(r.body.result, "processed");
  assert.equal(sql(`select count(*) from public.magic_operation_logs where account_id = '${acctA}' and action = 'billing.payment_failed' and outcome = 'failure'`), "1");
  S.subs.get("sub_1")!.status = "past_due";
  await deliver("customer.subscription.updated", { id: "sub_1" });
  assert.equal(sql(`select plan_id || '/' || status from public.magic_subscriptions where account_id = '${acctA}'`), "builder/past_due");
  assert.equal(await planOf(acctA), "builder");
  const stranger = await deliver("invoice.payment_failed", { id: "in_2", object: "invoice", customer: "cus_guestlist_team" });
  assert.equal(stranger.body.result, "ignored");
});

test("gating (billing live): Free can't use paid features, and is stopped before any provider call", async () => {
  const before = S.vercelCalls.length;
  await assert.rejects(health.diagnose(actor(acctB, OTHER, "free"), pB, "site is slow"), (e: unknown) => e instanceof MagicError && e.code === "limit_reached" && /Builder/.test(e.message));
  await assert.rejects(health.executeRepairs(actor(acctB, OTHER, "free"), pB, ["redeploy" as never], { origin: ORIGIN }), (e: unknown) => e instanceof MagicError && e.code === "limit_reached");
  await assert.rejects(backups.createConfigSnapshot(actor(acctB, OTHER, "free"), pB), (e: unknown) => e instanceof MagicError && e.code === "limit_reached");
  await assert.rejects(backups.requestPitrRestore(actor(acctB, OTHER, "free"), pB, { targetUnix: 1 }), (e: unknown) => e instanceof MagicError && e.code === "limit_reached");
  assert.equal(S.vercelCalls.length, before);
});

test("cancellation: back to Free, nothing deleted, new websites blocked until under the limit", async () => {
  // Kate made two more websites while on Builder.
  sql(`insert into public.magic_projects (account_id, name, slug, status) values ('${acctA}', 'Two', 'kate-two', 'active'), ('${acctA}', 'Three', 'kate-three', 'onboarding')`);
  S.subs.get("sub_1")!.status = "canceled";
  S.subs.get("sub_1")!.canceled_at = Math.floor(Date.now() / 1000);
  const r = await deliver("customer.subscription.deleted", { id: "sub_1" });
  assert.equal(r.body.result, "processed");
  assert.equal(sql(`select plan_id || '/' || status || '/' || (canceled_at is not null) from public.magic_subscriptions where account_id = '${acctA}'`), "free/canceled/true");
  assert.equal(await planOf(acctA), "free");
  assert.equal(sql(`select count(*) from public.magic_projects where account_id = '${acctA}' and status <> 'archived'`), "3", "existing websites untouched");
  assert.match(sql(`select summary from public.magic_operation_logs where account_id = '${acctA}' and action = 'billing.subscription_updated' order by created_at desc limit 1`), /Existing websites keep working/);
  // Over the limit with a draft: the draft is resumed, nothing new is created.
  const resumed = await projects.startOnboarding(actor(acctA, OWNER, "free"), { forceNew: true });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.project.slug, "kate-three");
  sql(`update public.magic_projects set status = 'active' where slug = 'kate-three'`);
  await assert.rejects(projects.startOnboarding(actor(acctA, OWNER, "free"), { forceNew: true }), (e: unknown) => e instanceof MagicError && e.code === "limit_reached");
  assert.equal(sql(`select count(*) from public.magic_projects where account_id = '${acctA}'`), "3");
});

test("re-subscribe: a late cancel event for the old subscription doesn't undo the new one", async () => {
  S.subs.set("sub_2", sub("sub_2", "active", "price_magic_agency", "cus_kate", { magic_account_id: acctA }));
  await deliver("customer.subscription.created", { id: "sub_2" });
  assert.equal(await planOf(acctA), "agency");
  const late = await deliver("customer.subscription.deleted", { id: "sub_1" });
  assert.equal(late.body.result, "ignored");
  assert.equal(sql(`select plan_id || '/' || stripe_subscription_id from public.magic_subscriptions where account_id = '${acctA}'`), "agency/sub_2");
});

test("a failed handler is retried on redelivery (receipt marked failed, then processed)", async () => {
  S.subs.delete("sub_gone");
  const r = await deliver("customer.subscription.updated", { id: "sub_gone" }, { id: "evt_retry" });
  assert.equal(r.status, 500);
  assert.equal(sql(`select status from public.magic_webhook_events where event_id = 'evt_retry'`), "failed");
  S.subs.set("sub_gone", sub("sub_gone", "active", "price_guestlist_pro", "cus_x"));
  const again = await deliver("customer.subscription.updated", { id: "sub_gone" }, { id: "evt_retry" });
  assert.equal(again.status, 200);
  assert.equal(sql(`select status from public.magic_webhook_events where event_id = 'evt_retry'`), "ignored");
});

test("usage: audited actions are counted per account; billing summary shows plan, limit and usage", async () => {
  await audit({ accountId: acctA, actorType: "claude", actorUserId: OWNER, action: "mcp.magic_list_projects", summary: "x" });
  await audit({ accountId: acctA, actorType: "claude", actorUserId: OWNER, action: "mcp.magic_list_projects", summary: "x" });
  await audit({ accountId: acctA, actorType: "claude", actorUserId: OWNER, action: "mcp.magic_deploy", outcome: "failure", summary: "x" });
  await audit({ accountId: acctA, actorType: "admin", actorUserId: STAFF, action: "mcp.magic_list_projects", summary: "admin" });
  await usage.recordUsage(acctA, "BAD EVENT NAME");
  const u = await usage.usageThisMonth(createAdminClient(), acctA);
  assert.equal(u.totals.find((t) => t.event === "mcp:magic_list_projects")?.total, 2);
  assert.ok(!u.totals.some((t) => t.event === "mcp:magic_deploy"), "failures aren't counted");
  assert.equal((await usage.usageThisMonth(createAdminClient(), acctB)).totals.length, 0, "B sees none of A's usage");
  const summary = await ent.getBillingSummary({ accountId: acctA, supabase: createAdminClient(), plan: getMagicPlan("agency") });
  // (Project counts use PostgREST's count=exact, which the fake doesn't implement; covered by unit tests.)
  assert.equal(summary.subscription?.status, "active");
  assert.ok(summary.usage.some((x) => x.label === "Claude: list projects"));
  const free = await ent.getBillingSummary({ accountId: acctA, supabase: createAdminClient(), plan: getMagicPlan("free") });
  assert.ok(free.locked.includes("Magic Fix"));
});

test("admin metrics: MRR, funnel and usage, aggregate only", async () => {
  const m = await metrics.platformMetrics();
  assert.equal(m.revenue.mrrUsd, 49);
  assert.equal(m.revenue.paying.agency, 1);
  // (The "signed up" count uses count=exact, which the fake doesn't implement.)
  assert.ok(m.funnel[1].count >= 2);
  assert.equal(m.funnel.at(-1)!.count, 1);
  assert.ok(m.usage30.some((x) => x.event === "mcp:magic_list_projects" && x.total >= 2));
  assert.ok(!JSON.stringify(m).includes(acctA), "no account ids in metrics");
});

test("support: platform admins only; every view and action lands in the customer's activity", async () => {
  await assert.rejects(support.searchAccounts(OWNER, "Kate"), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  await assert.rejects(support.getAccountForSupport(OWNER, acctB), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  await assert.rejects(support.grantComp(OWNER, acctB, { planId: "agency", reason: "nope" }), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  sql(`insert into public.magic_platform_admins (user_id) values ('${STAFF}') on conflict do nothing`);

  const found = await support.searchAccounts(STAFF, "kate-two");
  assert.deepEqual(found.map((a) => a.id), [acctA]);
  assert.equal(found[0].projects, 3);
  assert.deepEqual(await support.searchAccounts(STAFF, "zzz-nothing"), []);
  assert.deepEqual((await support.searchAccounts(STAFF, "%,)(")).length >= 0, true, "filter metacharacters are harmless");

  const v = await support.getAccountForSupport(STAFF, acctA);
  assert.equal(v.effectivePlan, "Agency");
  assert.equal(v.members.length, 2);
  assert.ok(v.members.some((m) => m.email === "member@s9.test"));
  assert.equal(v.subscription?.has_stripe_customer, true);
  const blob = JSON.stringify(v);
  assert.ok(!blob.includes("cus_kate"), "no Stripe ids for support either");
  assert.ok(!/access_token|vca_/.test(blob), "no credentials");
  assert.equal(sql(`select count(*) from public.magic_operation_logs where account_id = '${acctA}' and action = 'support.viewed' and actor_type = 'admin'`), "1");
});

test("support: complimentary plan with a reason and end date; revoking keeps websites", async () => {
  await assert.rejects(support.grantComp(STAFF, acctB, { planId: "agency", reason: "x" }), /reason/);
  await assert.rejects(support.grantComp(STAFF, acctB, { planId: "agency", until: "2020-01-01", reason: "Launch partner" }), /future/);
  await assert.rejects(support.grantComp(STAFF, acctB, { planId: "free" as never, reason: "Launch partner" }), MagicError);
  await support.grantComp(STAFF, acctB, { planId: "builder", until: new Date(Date.now() + 7 * 86400_000).toISOString(), reason: "Launch partner" });
  assert.equal(await planOf(acctB), "builder");
  assert.match(sql(`select summary from public.magic_operation_logs where account_id = '${acctB}' and action = 'support.comp_granted' and actor_type = 'admin'`), /Builder plan until/);
  // No usage counted for admin actions.
  assert.equal(sql(`select count(*) from public.magic_usage_events where account_id = '${acctB}'`), "0");
  // Expiry is honoured without a job.
  sql(`update public.magic_subscriptions set comp_until = now() - interval '1 minute' where account_id = '${acctB}'`);
  assert.equal(await planOf(acctB), "free");
  sql(`update public.magic_subscriptions set comp_until = null where account_id = '${acctB}'`);
  assert.equal(await planOf(acctB), "builder");
  await assert.rejects(support.revokeComp(STAFF, acctB, ""), /reason/);
  await support.revokeComp(STAFF, acctB, "Partnership ended");
  assert.equal(await planOf(acctB), "free");
  await assert.rejects(support.revokeComp(STAFF, acctB, "Again"), /no complimentary plan/);
  assert.equal(sql(`select count(*) from public.magic_projects where account_id = '${acctB}'`), "1");
});

test("support: retry a failed setup as the customer who started it, never as staff", async () => {
  wfId = sql(`insert into public.magic_workflows (account_id, project_id, kind, status, idempotency_key, current_step, last_error, created_by) values ('${acctA}', '${pA}', 'initial_setup', 'failed', 'wf-s9', 'create_repository', 'GitHub timed out', '${OWNER}') returning id`);
  sql(`insert into public.magic_workflow_steps (workflow_id, account_id, step_key, position, status, attempts, last_error) values ('${wfId}', '${acctA}', 'create_repository', 1, 'failed', 5, 'GitHub timed out')`);
  await assert.rejects(support.resumeWorkflowForCustomer(OWNER, acctA, wfId, "please"), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  await assert.rejects(support.resumeWorkflowForCustomer(STAFF, acctB, wfId, "wrong account"), /doesn't exist/);
  await assert.rejects(support.resumeWorkflowForCustomer(STAFF, acctA, wfId, ""), /reason/);
  await support.resumeWorkflowForCustomer(STAFF, acctA, wfId, "GitHub outage over");
  assert.equal(sql(`select status || '/' || created_by from public.magic_workflows where id = '${wfId}'`), `queued/${OWNER}`, "still acts for the customer");
  assert.equal(sql(`select status || '/' || attempts from public.magic_workflow_steps where workflow_id = '${wfId}'`), "queued/0");
  assert.equal(sql(`select count(*) from public.magic_jobs where workflow_id = '${wfId}' and status = 'queued'`), "1");
  assert.equal(sql(`select count(*) from public.magic_operation_logs where account_id = '${acctA}' and action = 'support.workflow_resumed' and actor_type = 'admin'`), "1");
  await assert.rejects(support.resumeWorkflowForCustomer(STAFF, acctA, wfId, "again"), /Only a failed setup/);
});

test("customer Stripe keys: people only, shape checks before any call, replace needs consent, bad keys rejected", async () => {
  const keys = { secretKey: CUSTOMER_SK, publishableKey: CUSTOMER_PK, allowLive: false, replaceExisting: false };
  await assert.rejects(payments.saveStripeKeys(actor(acctA, OWNER, "agency", "claude"), pA, keys), (e: unknown) => e instanceof MagicError && e.code === "forbidden");
  await assert.rejects(payments.saveStripeKeys(actor(acctA, MEMBER, "agency", "user", false), pA, keys), (e: unknown) => e instanceof MagicError && e.code === "forbidden");
  await assert.rejects(payments.saveStripeKeys(actor(acctB, OTHER, "free"), pA, keys), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  await assert.rejects(payments.saveStripeKeys(actor(acctA, OWNER, "agency"), pA, { ...keys, publishableKey: key("pk", "live") }), /test key and the other is live/);
  await assert.rejects(payments.saveStripeKeys(actor(acctA, OWNER, "agency"), pA, { ...keys, secretKey: key("sk", "live"), publishableKey: key("pk", "live") }), /Use live keys/);
  assert.equal(S.accountCalls.length, 0, "no Stripe call for malformed input");

  await assert.rejects(payments.saveStripeKeys(actor(acctA, OWNER, "agency"), pA, keys), /already has a STRIPE_SECRET_KEY that Magic didn't add/);
  assert.equal(S.accountCalls.length, 0);
  assert.equal(S.envPosts.length, 0);

  await assert.rejects(payments.saveStripeKeys(actor(acctA, OWNER, "agency"), pA, { ...keys, secretKey: BAD_SK, replaceExisting: true }), /didn't accept that secret key/);
  assert.equal(S.envPosts.length, 0, "nothing saved for a rejected key");
});

test("customer Stripe keys: checked with Stripe, saved on Vercel (secret = sensitive), never stored by Magic", async () => {
  const out = await payments.saveStripeKeys(actor(acctA, OWNER, "agency"), pA, { secretKey: ` ${CUSTOMER_SK} `, publishableKey: CUSTOMER_PK, allowLive: false, replaceExisting: true });
  assert.deepEqual(out, { accountName: "Kate Shop", mode: "test", configured: ["STRIPE_SECRET_KEY", "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY"] });
  const body = S.envPosts[0] as { key: string; value: string; target: string[]; type: string }[];
  assert.deepEqual(body.map((v) => [v.key, v.target.join(","), v.type]), [
    ["STRIPE_SECRET_KEY", "production,preview", "sensitive"],
    ["NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY", "production,preview,development", "encrypted"],
  ]);
  assert.equal(body[0].value, CUSTOMER_SK, "trimmed key sent to Vercel");
  const dump = sql(`select coalesce(string_agg(t::text, ' '), '') from (
      select row_to_json(r) t from public.magic_provider_resources r where account_id = '${acctA}'
      union all select row_to_json(l) from public.magic_operation_logs l where account_id = '${acctA}'
      union all select row_to_json(e) from public.magic_environment_variables e where account_id = '${acctA}'
      union all select row_to_json(c) from public.magic_credentials c where account_id = '${acctA}') x`);
  assert.ok(!dump.includes("kAte"), "no key material anywhere in Magic's database");
  assert.equal(sql(`select external_id || '/' || external_name || '/' || (metadata->>'mode') from public.magic_provider_resources where project_id = '${pA}' and provider = 'stripe' and status = 'active'`), "acct_kate123/Kate Shop/test");
  assert.equal(sql(`select count(*) from public.magic_environment_variables where project_id = '${pA}' and source_provider = 'stripe'`), "5");

  const st = await payments.getPaymentsStatus(actor(acctA, MEMBER, "agency", "claude", false), pA);
  assert.equal(st.connected, true);
  assert.equal(st.account?.mode, "test");
  assert.equal(st.account?.keyKind, "Secret test key");
  assert.ok(!JSON.stringify(st).includes("kAte"));
  await assert.rejects(payments.getPaymentsStatus(actor(acctB, OTHER), pA), (e: unknown) => e instanceof MagicError && e.code === "not_found");

  // Replacing later doesn't need the "replace" tick: Magic set these.
  S.envPosts.length = 0;
  await payments.saveStripeKeys(actor(acctA, OWNER, "agency"), pA, { secretKey: CUSTOMER_SK, publishableKey: CUSTOMER_PK, allowLive: false, replaceExisting: false });
  assert.equal(S.envPosts.length, 1);

  await payments.forgetStripe(actor(acctA, OWNER, "agency"), pA);
  assert.equal((await payments.getPaymentsStatus(actor(acctA, OWNER, "agency"), pA)).connected, false);
  assert.equal(sql(`select count(*) from public.magic_operation_logs where project_id = '${pA}' and action = 'stripe.forgotten'`), "1");
});
