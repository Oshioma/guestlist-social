// Stage 7a service e2e: lib/magic/server/domains.ts (+ approval-run, the
// configure_domain step) against the throwaway Postgres (fake-postgrest) and
// in-process fakes of the Vercel API, Google DoH and the customer's website.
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

const DB = process.env.MAGIC_TEST_DB_URL!;
const sql = (s: string) => execFileSync("psql", [DB, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-c", s]).toString().trim();

type PD = { name: string; apexName: string; projectId: string; verified: boolean; redirect?: string | null; redirectStatusCode?: number | null; verification?: unknown[] };
const v = {
  projectDomains: new Map<string, PD>(),
  otherProject: new Set<string>(["taken.test"]),
  configured: new Set<string>(),
  ns: new Map<string, string[]>([
    ["kate-bakes.test", ["ns1.domaincontrol.com", "ns2.domaincontrol.com"]],
    ["vdns.test", ["ns1.vercel-dns.com", "ns2.vercel-dns.com"]],
    ["clash.test", ["ns1.vercel-dns.com", "ns2.vercel-dns.com"]],
  ]),
  records: new Map<string, { id: string; name: string; type: string; value: string }[]>([["clash.test", [{ id: "rec_1", name: "", type: "A", value: "192.0.2.50" }]]]),
  createdRecords: [] as { apex: string; name: string; type: string; value: string }[],
  https: new Set<string>(),
  calls: [] as string[],
  buys: [] as { domain: string; body: Record<string, unknown> }[],
  buyMode: "ok" as "ok" | "mismatch" | "timeout",
  orderStatus: "purchasing" as string,
  boughtDomains: new Set<string>(),
  available: new Set<string>(["new-bakery.test", "mismatch.test", "slow.test"]),
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const method = (init?.method ?? "GET").toUpperCase();
  if (url.hostname === "dns.google") {
    const name = url.searchParams.get("name")!;
    const ns = v.ns.get(name);
    return json(200, ns ? { Status: 0, Answer: ns.map((d) => ({ name, type: 2, TTL: 300, data: d + "." })) } : { Status: 3 });
  }
  if (url.protocol === "https:" && url.hostname !== "api.vercel.com" && url.hostname !== "127.0.0.1") {
    if (v.https.has(url.hostname)) return new Response(null, { status: 200 });
    throw new TypeError("fetch failed (TLS)");
  }
  if (url.hostname !== "api.vercel.com") return realFetch(input, init);
  const path = url.pathname;
  v.calls.push(`${method} ${path}`);
  if (path === "/v2/oauth/access_token") return json(200, { access_token: `vca_${"x".repeat(24)}`, token_type: "Bearer", expires_in: 3600, team_id: "team_1" });
  assert.equal(url.searchParams.get("teamId"), "team_1", `teamId on ${path}`);
  let m = /^\/v10\/projects\/prj_1\/domains$/.exec(path);
  if (m && method === "POST") {
    const b = JSON.parse(String(init!.body));
    if (v.otherProject.has(b.name)) return json(409, { error: { code: "domain_already_in_use", message: "Domain is already in use by another project" } });
    if (v.projectDomains.has(b.name)) return json(409, { error: { code: "domain_already_exists", message: "exists" } });
    const apex = b.name.replace(/^www\./, "");
    const pd: PD = { name: b.name, apexName: apex, projectId: "prj_1", verified: true, redirect: b.redirect ?? null, redirectStatusCode: b.redirectStatusCode ?? null };
    v.projectDomains.set(b.name, pd);
    return json(200, pd);
  }
  m = /^\/v9\/projects\/prj_1\/domains\/([^/]+)(\/verify)?$/.exec(path);
  if (m) {
    const host = decodeURIComponent(m[1]);
    const pd = v.projectDomains.get(host);
    if (method === "DELETE") {
      v.projectDomains.delete(host);
      return json(200, {});
    }
    if (!pd) return json(404, { error: { code: "not_found", message: "not found" } });
    if (m[2]) return pd.verified ? json(200, pd) : json(400, { error: { code: "missing_txt_record", message: "no txt" } });
    if (method === "PATCH") {
      Object.assign(pd, JSON.parse(String(init!.body)));
      return json(200, pd);
    }
    return json(200, pd);
  }
  m = /^\/v6\/domains\/([^/]+)\/config$/.exec(path);
  if (m) {
    assert.equal(url.searchParams.get("projectIdOrName"), "prj_1");
    const host = decodeURIComponent(m[1]);
    const ok = v.configured.has(host);
    return json(200, { misconfigured: !ok, configuredBy: ok ? "A" : null, acceptedChallenges: [], recommendedIPv4: [{ rank: 1, value: ["203.0.113.7"] }], recommendedCNAME: [{ rank: 1, value: "abc.vercel-dns-017.com." }] });
  }
  m = /^\/v5\/domains\/([^/]+)\/records$/.exec(path);
  if (m && method === "GET") return json(200, { records: v.records.get(decodeURIComponent(m[1])) ?? [], pagination: { count: 0, next: null, prev: null } });
  m = /^\/v2\/domains\/([^/]+)\/records$/.exec(path);
  if (m && method === "POST") {
    const apex = decodeURIComponent(m[1]);
    const b = JSON.parse(String(init!.body));
    v.createdRecords.push({ apex, name: b.name, type: b.type, value: b.value });
    v.configured.add(b.name ? `${b.name}.${apex}` : apex);
    return json(200, { uid: "rec_new" });
  }
  m = /^\/v1\/registrar\/domains\/([^/]+)\/(availability|price|contact-info\/schema|buy)$/.exec(path);
  if (m) {
    const d = decodeURIComponent(m[1]);
    if (m[2] === "availability") return json(200, { available: v.available.has(d) });
    if (m[2] === "price") return json(200, { years: 1, purchasePrice: 11.25, renewalPrice: 20, transferPrice: 11.25 });
    if (m[2] === "contact-info/schema") return json(200, {});
    if (m[2] === "buy" && method === "POST") {
      const body = JSON.parse(String(init!.body));
      v.buys.push({ domain: d, body });
      if (v.buyMode === "mismatch") return json(400, { status: 400, code: "expected_price_mismatch", message: "price changed" });
      if (v.buyMode === "timeout") {
        v.boughtDomains.add(d); // it actually went through
        return json(503, { error: { code: "internal", message: "upstream timeout" } });
      }
      v.boughtDomains.add(d);
      return json(200, { orderId: "ord_1", _links: {} });
    }
  }
  m = /^\/v1\/registrar\/orders\/([^/]+)$/.exec(path);
  if (m) return json(200, { orderId: m[1], status: v.orderStatus, domains: [{ purchaseType: "purchase", autoRenew: true, years: 1, domainName: "new-bakery.test", status: v.orderStatus === "completed" ? "completed" : "pending", price: 11.25 }] });
  m = /^\/v5\/domains\/([^/]+)$/.exec(path);
  if (m) {
    const d = decodeURIComponent(m[1]);
    return v.boughtDomains.has(d) ? json(200, { domain: { name: d, boughtAt: Date.now() } }) : json(404, { error: { code: "not_found", message: "nope" } });
  }
  return json(404, { error: { code: "not_found", message: `fake vercel: ${method} ${path}` } });
}) as typeof fetch;

const dom = await import("@/lib/magic/server/domains");
const run = await import("@/lib/magic/server/approval-run");
const ap = await import("@/lib/magic/server/approvals");
const { STEP_RUNNERS } = await import("@/lib/magic/workflow/steps");
const { createAdminClient } = await import("@/lib/supabase/admin");
const { MagicError } = await import("@/lib/magic/server/projects");
const { inferSetupPlan } = await import("@/lib/magic/requirements");

const USER_A = "00000000-0000-0000-0000-00000000e7a1";
const USER_B = "00000000-0000-0000-0000-00000000e7b1";
let acctA = "", acctB = "", projectA = "", conn = "";
const actor = (accountId: string, userId: string, via: "user" | "claude" | "system" = "user", canWrite = true) => ({ accountId, userId, supabase: createAdminClient(), plan: {} as never, canWrite, via });
const contact = { firstName: "Kate", lastName: "Baker", email: "kate@example.test", phone: "+44 20 7946 0958", address1: "1 High St", city: "London", state: "Greater London", zip: "N1 1AA", country: "GB" };

test("seed: website on Vercel", () => {
  sql(`insert into auth.users (id, email) values ('${USER_A}', 'a7@e2e.test'), ('${USER_B}', 'b7@e2e.test') on conflict do nothing`);
  acctA = sql(`select public.magic_ensure_account('${USER_A}', 'A7 Co')`);
  acctB = sql(`select public.magic_ensure_account('${USER_B}', 'B7 Co')`);
  const plan = inferSetupPlan({ siteType: "business", needsAccounts: "no", needsEmail: "no", needsPayments: "no", hasDomain: "yes", domain: "kate-bakes.test" });
  const pj = JSON.stringify(plan).replace(/'/g, "''");
  projectA = sql(`insert into public.magic_projects (account_id, name, slug, status, setup_plan, live_url, primary_domain, domain_workflow) values ('${acctA}', 'Kate Bakes', 'kate-bakes', 'active', '${pj}'::jsonb, 'https://kate-bakes.vercel.app', 'kate-bakes.test', 'external_dns') returning id`);
  conn = sql(`insert into public.magic_provider_connections (account_id, provider, status, external_account_id, external_account_name, metadata, connected_at) values ('${acctA}', 'vercel', 'connected', 'icfg_kate', 'Kate', '{"team_id":"team_1","kind":"team"}', now()) returning id`);
  sql(`insert into public.magic_provider_resources (account_id, project_id, connection_id, provider, resource_type, external_id, external_name, status, metadata) values ('${acctA}', '${projectA}', '${conn}', 'vercel', 'project', 'prj_1', 'kate-bakes', 'active', '{}')`);
});

test("workflow B: connect apex + www (308 redirect), records come from Vercel, nothing at the DNS host is touched", async () => {
  const ov = await dom.connectDomain(actor(acctA, USER_A), projectA, "https://www.Kate-Bakes.test/about");
  assert.equal(ov.domains.length, 2);
  const apex = ov.domains.find((d) => d.hostname === "kate-bakes.test")!;
  const www = ov.domains.find((d) => d.hostname === "www.kate-bakes.test")!;
  assert.ok(apex.isCanonical);
  assert.equal(www.redirectTo, "kate-bakes.test");
  assert.equal(v.projectDomains.get("www.kate-bakes.test")!.redirectStatusCode, 308);
  assert.equal(apex.dnsProvider, "GoDaddy");
  assert.equal(apex.workflow, "external_dns");
  assert.deepEqual(apex.instructions.map((i) => [i.type, i.host, i.value]), [["A", "@", "203.0.113.7"]]);
  assert.deepEqual(www.instructions.map((i) => [i.type, i.host, i.value]), [["CNAME", "www", "abc.vercel-dns-017.com"]]);
  assert.equal(v.createdRecords.length, 0, "external DNS: Magic never writes records");
  assert.equal(ov.allLive, false);
  assert.equal(sql(`select primary_domain || '|' || domain_workflow from public.magic_projects where id = '${projectA}'`), "kate-bakes.test|external_dns");
  // Repeat is safe (adopts what's there).
  const again = await dom.connectDomain(actor(acctA, USER_A), projectA, "kate-bakes.test");
  assert.equal(again.domains.length, 2);
});

test("configure_domain step waits (DNS pace) with a link, then completes once records + HTTPS work; live URL moves to the domain", async () => {
  const plan = inferSetupPlan({ siteType: "business", needsAccounts: "no", needsEmail: "no", needsPayments: "no", hasDomain: "yes", domain: "kate-bakes.test" });
  const project = { id: projectA, name: "Kate Bakes", primary_domain: "kate-bakes.test", setup_plan: plan } as never;
  const ctx = { actor: actor(acctA, USER_A, "system"), project, plan, origin: "https://magic.example", step: { id: "s", key: "configure_domain" as const, output: {}, approval_id: null, started_at: null }, finishedAt: {} };
  const w = (await STEP_RUNNERS.configure_domain(ctx)) as { kind: string; pace?: string; note: string; output?: Record<string, unknown> };
  assert.equal(w.kind, "waiting");
  assert.equal(w.pace, "dns");
  assert.match(w.note, /Add 2 DNS records .* at GoDaddy/);
  assert.equal(w.output?.connect_url, `https://magic.example/magic/projects/${projectA}/domains`);
  // The customer adds the records; Vercel issues the certificate.
  v.configured.add("kate-bakes.test");
  v.configured.add("www.kate-bakes.test");
  v.https.add("kate-bakes.test");
  v.https.add("www.kate-bakes.test");
  const d = (await STEP_RUNNERS.configure_domain(ctx)) as { kind: string; note?: string };
  assert.equal(d.kind, "completed");
  assert.equal(sql(`select live_url from public.magic_projects where id = '${projectA}'`), "https://kate-bakes.test");
  assert.equal(sql(`select count(*) from public.magic_operation_logs where project_id = '${projectA}' and action = 'domain.live'`), "1");
});

test("a domain on another Vercel project: clear message, nothing recorded", async () => {
  await assert.rejects(dom.connectDomain(actor(acctA, USER_A), projectA, "taken.test"), (e: unknown) => e instanceof MagicError && /another Vercel project/.test(e.message));
  assert.equal(sql(`select count(*) from public.magic_domains where hostname like '%taken.test'`), "0");
});

test("workflow C: Magic adds a missing record on Vercel DNS, but never replaces an existing one", async () => {
  // Second website for C cases.
  const p2 = sql(`insert into public.magic_projects (account_id, name, slug, status) values ('${acctA}', 'V', 'v-site', 'active') returning id`);
  sql(`insert into public.magic_provider_resources (account_id, project_id, connection_id, provider, resource_type, external_id, external_name, status, metadata) values ('${acctA}', '${p2}', '${conn}', 'vercel', 'project', 'prj_1', 'v', 'active', '{}')`);
  v.createdRecords.length = 0;
  const ov = await dom.connectDomain(actor(acctA, USER_A), p2, "vdns.test");
  assert.deepEqual(v.createdRecords.map((r) => [r.apex, r.name, r.type]).sort(), [["vdns.test", "", "A"], ["vdns.test", "www", "CNAME"]]);
  const apex = ov.domains.find((d) => d.hostname === "vdns.test")!;
  assert.equal(apex.workflow, "vercel_dns");
  assert.equal(apex.state, "connected");
  // Clash: existing A record at the apex pointing elsewhere.
  v.createdRecords.length = 0;
  const ov2 = await dom.connectDomain(actor(acctA, USER_A), p2, "clash.test");
  const clash = ov2.domains.find((d) => d.hostname === "clash.test")!;
  assert.ok(!v.createdRecords.some((r) => r.apex === "clash.test" && r.name === ""), "existing apex record left alone");
  assert.match(clash.lastError ?? "", /already has a A record pointing to 192\.0\.2\.50/);
  assert.equal(sql(`select array_length(array(select hostname from public.magic_domains where project_id = '${p2}' and is_canonical), 1)`), "1", "one main address per website");
  // Remove: takes it off Vercel (and its www), DNS untouched.
  const after = await dom.removeDomain(actor(acctA, USER_A), p2, "clash.test");
  assert.ok(!after.domains.some((d) => d.hostname.endsWith("clash.test")));
  assert.ok(!v.projectDomains.has("clash.test") && !v.projectDomains.has("www.clash.test"));
});

test("tenant isolation and roles", async () => {
  await assert.rejects(dom.checkDomains(actor(acctB, USER_B), projectA), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  await assert.rejects(dom.connectDomain(actor(acctB, USER_B), projectA, "evil.test"), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  await assert.rejects(dom.connectDomain(actor(acctA, USER_A, "user", false), projectA, "x.test"), (e: unknown) => e instanceof MagicError && e.code === "forbidden");
  await assert.rejects(dom.checkDomainAvailability(actor(acctB, USER_B), "new-bakery.test"), /Connect Vercel first/);
});

test("buying: availability → approval (nothing bought) → only a person approves → bought once → connected; contact details scrubbed", async () => {
  const a = await dom.checkDomainAvailability(actor(acctA, USER_A), "new-bakery.test");
  assert.deepEqual([a.available, a.price, a.renewalPrice, a.canBuyHere], [true, 11.25, 20, true]);
  assert.equal((await dom.checkDomainAvailability(actor(acctA, USER_A), "kate-bakes.test")).available, false);
  await assert.rejects(dom.checkDomainAvailability(actor(acctA, USER_A), "www.new-bakery.test"), /bought as a whole/);
  await assert.rejects(dom.requestDomainPurchase(actor(acctA, USER_A), projectA, { domain: "new-bakery.test", contact: { ...contact, phone: "07946" } }), /country code/);

  const { approval } = await dom.requestDomainPurchase(actor(acctA, USER_A, "claude"), projectA, { domain: "new-bakery.test", contact });
  assert.equal(v.buys.length, 0, "asking buys nothing");
  assert.equal(approval.risk, "high");
  assert.match(approval.summary, /\$11\.25/);
  const fp = String(approval.plan.fingerprint);
  await assert.rejects(run.approveAndRun(actor(acctA, USER_A, "claude"), approval.id, fp), /Claude can ask/);
  await assert.rejects(run.approveAndRun(actor(acctB, USER_B), approval.id, fp), (e: unknown) => e instanceof MagicError && e.code === "not_found");

  v.orderStatus = "purchasing";
  const out = await run.approveAndRun(actor(acctA, USER_A), approval.id, fp);
  assert.equal(v.buys.length, 1);
  assert.equal(v.buys[0].body.expectedPrice, 11.25);
  assert.equal(v.buys[0].body.autoRenew, true);
  assert.equal((v.buys[0].body.contactInformation as Record<string, string>).phone, "+442079460958");
  assert.equal(out.result.status, "pending");
  await assert.rejects(run.approveAndRun(actor(acctA, USER_A), approval.id, fp), /already decided/);
  assert.equal(v.buys.length, 1, "never twice");
  const stored = await ap.getApproval(actor(acctA, USER_A), approval.id);
  const c = stored.plan.contact as Record<string, unknown>;
  assert.equal(c.removed, true);
  assert.equal(c.phone, undefined, "phone not kept");
  assert.equal(c.email, undefined, "email not kept");

  // Vercel completes the order; the next check connects it.
  v.orderStatus = "completed";
  v.ns.set("new-bakery.test", ["ns1.vercel-dns.com", "ns2.vercel-dns.com"]);
  const ov = await dom.checkDomains(actor(acctA, USER_A), projectA);
  assert.equal(ov.orders[0].status, "completed");
  assert.ok(ov.domains.some((d) => d.hostname === "new-bakery.test" && d.isCanonical), "connected as the main address");
});

test("price changed: nothing bought, clear message; unclear answer: order marked unknown and reconciled, never repeated", async () => {
  v.buyMode = "mismatch";
  const r1 = await dom.requestDomainPurchase(actor(acctA, USER_A), projectA, { domain: "mismatch.test", contact });
  await assert.rejects(run.approveAndRun(actor(acctA, USER_A), r1.approval.id, String(r1.approval.plan.fingerprint)), /price changed.*Nothing was bought/);
  assert.equal(sql(`select status from public.magic_domain_orders where domain = 'mismatch.test'`), "failed");

  v.buyMode = "timeout";
  const before = v.buys.length;
  const r2 = await dom.requestDomainPurchase(actor(acctA, USER_A), projectA, { domain: "slow.test", contact });
  await assert.rejects(run.approveAndRun(actor(acctA, USER_A), r2.approval.id, String(r2.approval.plan.fingerprint)), /Don't buy it again/);
  assert.equal(v.buys.length, before + 1, "the purchase POST is never retried");
  assert.equal(sql(`select status from public.magic_domain_orders where domain = 'slow.test'`), "unknown");
  // A second request for the same domain can't start while it's unknown.
  const r3 = await dom.requestDomainPurchase(actor(acctA, USER_A), projectA, { domain: "slow.test", contact });
  await assert.rejects(run.approveAndRun(actor(acctA, USER_A), r3.approval.id, String(r3.approval.plan.fingerprint)), /already in progress/);
  assert.equal(v.buys.length, before + 1);
  // Reconcile: after a minute, Magic looks the domain up on the account.
  sql(`update public.magic_domain_orders set created_at = now() - interval '2 minutes' where domain = 'slow.test'`);
  await dom.checkDomains(actor(acctA, USER_A), projectA);
  assert.equal(sql(`select status from public.magic_domain_orders where domain = 'slow.test' and status <> 'failed' limit 1`), "completed");
  v.buyMode = "ok";
});
