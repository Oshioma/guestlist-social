// Stage 7b service e2e: lib/magic/server/email.ts (+ the OAuth helpers, the
// configure_email step and the MCP tools' service calls) against the
// throwaway Postgres (fake-postgrest) and in-process fakes of the Resend API,
// Resend OAuth, Vercel, the Supabase Management API, Supabase Auth admin and
// Google DoH.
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
process.env.MAGIC_SUPABASE_OAUTH_CLIENT_ID = "sb-client";
process.env.MAGIC_SUPABASE_OAUTH_CLIENT_SECRET = "sb-secret";
delete process.env.MAGIC_RESEND_OAUTH_CLIENT_ID;

const DB = process.env.MAGIC_TEST_DB_URL!;
const sql = (s: string) => execFileSync("psql", [DB, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-c", s]).toString().trim();

const CLIENT_ID = "https://magic.example/api/magic/oauth/clients/resend.json";
type RRec = { record: string; name: string; type: string; value: string; status: string; priority?: number };
type RDom = { id: string; name: string; status: string; region: string; records: RRec[] };
const recordsFor = (status = "not_started"): RRec[] => [
  { record: "SPF", name: "send", type: "MX", value: "feedback-smtp.eu-west-1.amazonses.com", status, priority: 10 },
  { record: "SPF", name: "send", type: "TXT", value: '"v=spf1 include:amazonses.com ~all"', status },
  { record: "DKIM", name: "resend._domainkey", type: "TXT", value: "p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQ", status },
];

const S = {
  refresh: "rt_1",
  usedRefresh: new Set<string>(),
  refreshCalls: 0,
  tokenCalls: [] as URLSearchParams[],
  revoked: [] as string[],
  domains: new Map<string, RDom>(),
  conflict: new Set<string>(["taken-mail.test"]),
  createCalls: [] as Record<string, unknown>[],
  verifyCalls: 0,
  keys: [] as Record<string, unknown>[],
  emails: [] as { auth: string; body: Record<string, unknown>; idem: string | null }[],
  ns: new Map<string, string[]>([
    ["kate-mail.test", ["ns1.domaincontrol.com"]],
    ["vdns-mail.test", ["ns1.vercel-dns.com", "ns2.vercel-dns.com"]],
  ]),
  dmarc: new Set<string>(),
  vRecords: new Map<string, { id: string; name: string; type: string; value: string }[]>([
    ["vdns-mail.test", [{ id: "r0", name: "send", type: "TXT", value: "v=spf1 include:_spf.google.com ~all" }]],
  ]),
  vCreated: [] as { zone: string; body: Record<string, unknown> }[],
  envKeys: new Map<string, Set<string>>([["prj_1", new Set()], ["prj_2", new Set(["RESEND_API_KEY"])]]),
  envSets: [] as { project: string; body: { key: string; type: string; value: string; target: string[] }[] }[],
  smtpHost: new Map<string, string>([["abcdefghijklmnopqrst", ""], ["bcdefghijklmnopqrstu", "smtp.sendgrid.net"]]),
  smtpPatches: [] as { ref: string; body: Record<string, unknown> }[],
  calls: [] as string[],
};
let nDom = 0;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const jwt = (claims: Record<string, unknown>) => `eyJhbGciOiJFUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const method = (init?.method ?? "GET").toUpperCase();
  const headers = (init?.headers ?? {}) as Record<string, string>;
  if (url.hostname === "dns.google") {
    const name = url.searchParams.get("name")!;
    const type = url.searchParams.get("type");
    if (type === "TXT") return json(200, S.dmarc.has(name) ? { Status: 0, Answer: [{ name, type: 16, TTL: 300, data: '"v=DMARC1; p=none;"' }] } : { Status: 3 });
    const ns = S.ns.get(name);
    return json(200, ns ? { Status: 0, Answer: ns.map((d) => ({ name, type: 2, TTL: 300, data: d + "." })) } : { Status: 3 });
  }
  if (url.hostname === "127.0.0.1" && url.pathname.startsWith("/auth/v1/admin/users/")) {
    const id = url.pathname.split("/").pop();
    return json(200, { id, email: id?.endsWith("e8a1") ? "owner@kate.test" : "someone@else.test" });
  }
  if (url.hostname === "api.resend.com") {
    S.calls.push(`${method} ${url.pathname}`);
    assert.equal(headers["User-Agent"], "Magic-Setup", "Resend requires a User-Agent");
    if (url.pathname === "/oauth/token") {
      const body = new URLSearchParams(String(init!.body));
      S.tokenCalls.push(body);
      assert.equal(body.get("client_id"), CLIENT_ID);
      assert.ok(!headers.Authorization, "public client sends no Basic auth");
      if (body.get("grant_type") === "refresh_token") {
        S.refreshCalls++;
        const rt = body.get("refresh_token")!;
        if (S.usedRefresh.has(rt) || rt !== S.refresh) return json(400, { error: "invalid_grant", error_description: "reused" });
        S.usedRefresh.add(rt);
        S.refresh = `rt_${S.refreshCalls + 1}`;
        await new Promise((r) => setTimeout(r, 150));
        return json(200, { access_token: jwt({ sub: "team_kate", n: S.refreshCalls }), token_type: "Bearer", expires_in: 900, refresh_token: S.refresh, scope: "full_access" });
      }
      return json(400, { error: "unsupported_grant_type" });
    }
    if (url.pathname === "/oauth/revoke") {
      S.revoked.push(new URLSearchParams(String(init!.body)).get("token")!);
      return json(200, {});
    }
    const auth = headers.Authorization ?? "";
    if (url.pathname === "/emails" && method === "POST") {
      const body = JSON.parse(String(init!.body));
      S.emails.push({ auth, body, idem: headers["Idempotency-Key"] ?? null });
      return json(200, { id: `em_${S.emails.length}` });
    }
    assert.ok(auth.startsWith("Bearer eyJ"), `OAuth token on ${url.pathname}`);
    if (url.pathname === "/domains" && method === "GET") return json(200, { object: "list", has_more: false, data: [...S.domains.values()].map(({ records, ...d }) => d) });
    if (url.pathname === "/domains" && method === "POST") {
      const b = JSON.parse(String(init!.body));
      S.createCalls.push(b);
      if (S.conflict.has(b.name)) return json(403, { statusCode: 403, name: "validation_error", message: `The ${b.name} domain has been registered already.` });
      const d: RDom = { id: `0000000${++nDom}-aa82-4ff3-97de-514ae3000ee0`, name: b.name, status: "not_started", region: b.region, records: recordsFor() };
      S.domains.set(d.id, d);
      return json(200, d);
    }
    let m = /^\/domains\/([^/]+)(\/verify)?$/.exec(url.pathname);
    if (m) {
      const d = S.domains.get(m[1]);
      if (!d) return json(404, { statusCode: 404, name: "not_found", message: "Domain not found" });
      if (m[2]) {
        S.verifyCalls++;
        if (d.status === "not_started") {
          d.status = "pending";
          d.records = d.records.map((r) => ({ ...r, status: "pending" }));
        }
        return json(200, { object: "domain", id: d.id });
      }
      return json(200, { object: "domain", ...d });
    }
    if (url.pathname === "/api-keys" && method === "POST") {
      const b = JSON.parse(String(init!.body));
      S.keys.push(b);
      return json(200, { id: `key_${S.keys.length}`, object: "api_key", token: `re_sendingkey${S.keys.length}_${"x".repeat(20)}` });
    }
    m = /^\/api-keys\/(.+)$/.exec(url.pathname);
    if (m && method === "DELETE") throw new Error("Magic must never delete keys");
    return json(404, { statusCode: 404, name: "not_found", message: `fake resend ${method} ${url.pathname}` });
  }
  if (url.hostname === "api.vercel.com") {
    S.calls.push(`${method} ${url.pathname}`);
    if (url.pathname === "/v2/oauth/access_token") return json(200, { access_token: `vca_${"x".repeat(24)}`, token_type: "Bearer", expires_in: 3600, team_id: "team_1" });
    let m = /^\/v10\/projects\/(prj_\d)\/env$/.exec(url.pathname);
    if (m && method === "GET") return json(200, { envs: [...(S.envKeys.get(m[1]) ?? [])].map((key) => ({ key, type: "encrypted" })) });
    if (m && method === "POST") {
      const body = JSON.parse(String(init!.body));
      S.envSets.push({ project: m[1], body });
      for (const e of body) S.envKeys.get(m[1])!.add(e.key);
      return json(200, { created: body });
    }
    m = /^\/v5\/domains\/([^/]+)\/records$/.exec(url.pathname);
    if (m && method === "GET") return json(200, { records: S.vRecords.get(decodeURIComponent(m[1])) ?? [] });
    m = /^\/v2\/domains\/([^/]+)\/records$/.exec(url.pathname);
    if (m && method === "POST") {
      const zone = decodeURIComponent(m[1]);
      const body = JSON.parse(String(init!.body));
      S.vCreated.push({ zone, body });
      const list = S.vRecords.get(zone) ?? [];
      list.push({ id: `r${list.length + 1}`, name: body.name, type: body.type, value: body.value });
      S.vRecords.set(zone, list);
      return json(200, { uid: "rec_new" });
    }
    return json(404, { error: { code: "not_found", message: `fake vercel ${method} ${url.pathname}` } });
  }
  if (url.hostname === "api.supabase.com") {
    S.calls.push(`${method} ${url.pathname}`);
    const m = /^\/v1\/projects\/([a-z]{20})\/config\/auth$/.exec(url.pathname);
    if (m && method === "GET") return json(200, { smtp_host: S.smtpHost.get(m[1]) || null, site_url: "https://x" });
    if (m && method === "PATCH") {
      const body = JSON.parse(String(init!.body));
      S.smtpPatches.push({ ref: m[1], body });
      S.smtpHost.set(m[1], body.smtp_host);
      return json(200, {});
    }
    return json(404, { message: "fake supabase" });
  }
  return realFetch(input, init);
}) as typeof fetch;

const email = await import("@/lib/magic/server/email");
const creds = await import("@/lib/magic/server/credentials");
const { STEP_RUNNERS } = await import("@/lib/magic/workflow/steps");
const { createAdminClient } = await import("@/lib/supabase/admin");
const { MagicError } = await import("@/lib/magic/server/projects");
const { inferSetupPlan } = await import("@/lib/magic/requirements");

const USER_A = "00000000-0000-0000-0000-00000000e8a1";
const USER_B = "00000000-0000-0000-0000-00000000e8b1";
let acctA = "", acctB = "", p1 = "", p2 = "", p3 = "", rconn = "";
const actor = (accountId: string, userId: string, via: "user" | "claude" | "system" = "user", canWrite = true) => ({ accountId, userId, supabase: createAdminClient(), plan: {} as never, canWrite, via });
const CLIENT = { clientId: CLIENT_ID, clientSecret: null, kind: "metadata_document" as const };
const planFor = (domain: string) => inferSetupPlan({ siteType: "business", needsAccounts: "yes", needsEmail: "yes", needsPayments: "no", hasDomain: "yes", domain });

function seedProject(name: string, slug: string, domain: string, vercelProject: string, ref: string, vconn: string, sconn: string): string {
  const pj = JSON.stringify(planFor(domain)).replace(/'/g, "''");
  const id = sql(`insert into public.magic_projects (account_id, name, slug, status, setup_plan, primary_domain, domain_workflow) values ('${acctA}', '${name}', '${slug}', 'active', '${pj}'::jsonb, '${domain}', 'external_dns') returning id`);
  sql(`insert into public.magic_provider_resources (account_id, project_id, connection_id, provider, resource_type, external_id, external_name, status, metadata) values ('${acctA}', '${id}', '${vconn}', 'vercel', 'project', '${vercelProject}', '${slug}', 'active', '{}')`);
  sql(`insert into public.magic_provider_resources (account_id, project_id, connection_id, provider, resource_type, external_id, external_name, status, metadata) values ('${acctA}', '${id}', '${sconn}', 'supabase', 'supabase_project', '${ref}', '${slug}', 'active', '{"publishable_key":"sb_publishable_x"}')`);
  sql(`insert into public.magic_domains (account_id, project_id, hostname, workflow, is_canonical) values ('${acctA}', '${id}', 'www.${domain}', 'external_dns', true)`);
  return id;
}

test("seed: two websites on Vercel with databases", async () => {
  sql(`insert into auth.users (id, email) values ('${USER_A}', 'owner@kate.test'), ('${USER_B}', 'b8@e2e.test') on conflict do nothing`);
  acctA = sql(`select public.magic_ensure_account('${USER_A}', 'A8 Co')`);
  acctB = sql(`select public.magic_ensure_account('${USER_B}', 'B8 Co')`);
  const vconn = sql(`insert into public.magic_provider_connections (account_id, provider, status, external_account_id, external_account_name, metadata, connected_at) values ('${acctA}', 'vercel', 'connected', 'icfg_k8', 'Kate', '{"team_id":"team_1","kind":"team"}', now()) returning id`);
  const sconn = sql(`insert into public.magic_provider_connections (account_id, provider, status, external_account_id, external_account_name, metadata, connected_at) values ('${acctA}', 'supabase', 'connected', 'kate-org', 'Kate org', '{}', now()) returning id`);
  await creds.putCredential(acctA, sconn, "access_token", ["sbp", "oauth", "token", "x".repeat(16)].join("_"), new Date(Date.now() + 3600_000));
  p1 = seedProject("Kate Mail", "kate-mail", "kate-mail.test", "prj_1", "abcdefghijklmnopqrst", vconn, sconn);
  p2 = seedProject("Busy Site", "busy-site", "vdns-mail.test", "prj_2", "bcdefghijklmnopqrstu", vconn, sconn);
  p3 = sql(`insert into public.magic_projects (account_id, name, slug, status) values ('${acctA}', 'Taken', 'taken', 'active') returning id`);
});

test("before connecting: nothing is called, the step waits for Resend with a link", async () => {
  const v = await email.getProjectEmail(actor(acctA, USER_A), p1);
  assert.equal(v.connected, false);
  assert.equal(v.suggestedDomain, "kate-mail.test", "www stripped: send from the organisational domain");
  await assert.rejects(email.configureEmail(actor(acctA, USER_A), p1), /Resend isn't connected/);
  const plan = planFor("kate-mail.test");
  const ctx = { actor: actor(acctA, USER_A, "system"), project: { id: p1, name: "Kate Mail", setup_plan: plan, primary_domain: "kate-mail.test" } as never, plan, origin: "https://magic.example", step: { id: "s", key: "configure_email" as const, output: {}, approval_id: null, started_at: null }, finishedAt: {} };
  const w = (await STEP_RUNNERS.configure_email(ctx)) as { kind: string; wait?: string; output?: Record<string, unknown> };
  assert.equal(w.kind, "waiting");
  assert.equal(w.wait, "awaiting_authorisation");
  assert.equal(w.output?.connect_url, "https://magic.example/magic/connect");
  assert.ok(!S.calls.some((c) => c.includes("/domains")));
});

test("connect: scope is enforced, tokens stored encrypted, one connection per workspace", async () => {
  const base = { accessToken: jwt({ sub: "team_kate" }), refreshToken: "rt_1", accessExpiresAt: new Date(Date.now() + 900_000) };
  await assert.rejects(email.saveResendAuthorisation({ accountId: acctA, userId: USER_A, tokens: { ...base, scopes: ["emails:send"] }, client: CLIENT }), /full access/);
  const { connectionId } = await email.saveResendAuthorisation({ accountId: acctA, userId: USER_A, tokens: { ...base, scopes: ["full_access"] }, client: CLIENT });
  rconn = connectionId;
  const again = await email.saveResendAuthorisation({ accountId: acctA, userId: USER_A, tokens: { ...base, scopes: ["full_access"] }, client: CLIENT });
  assert.equal(again.connectionId, rconn, "reconnecting replaces, never duplicates");
  assert.equal(sql(`select count(*) from public.magic_provider_connections where account_id = '${acctA}' and provider = 'resend'`), "1");
  assert.equal(sql(`select external_account_id || '|' || (metadata->>'client_id') from public.magic_provider_connections where id = '${rconn}'`), `team_kate|${CLIENT_ID}`);
  const stored = sql(`select string_agg(ciphertext, ',') from public.magic_credentials where connection_id = '${rconn}'`);
  assert.ok(!stored.includes("rt_1") && !stored.includes("eyJ"), "tokens are never stored in plain text");
});

test("refresh: rotated token stored first; concurrent requests refresh ONCE; a replayed token disconnects cleanly", async () => {
  sql(`update public.magic_credentials set expires_at = now() - interval '1 minute' where connection_id = '${rconn}' and kind = 'access_token'`);
  const [a, b, c] = await Promise.all([email.resendAccessToken(acctA), email.resendAccessToken(acctA), email.resendAccessToken(acctA)]);
  assert.equal(S.refreshCalls, 1, "Resend revokes the grant if an old refresh token is replayed, so only one refresh may run");
  assert.equal(a.token, b.token);
  assert.equal(b.token, c.token);
  assert.equal((await creds.getCredential(acctA, rconn, "refresh_token"))!.value, "rt_2", "the rotated refresh token replaced the old one");
  // Simulate a lost rotation (old token replayed): Magic marks the connection expired, asks to reconnect.
  await creds.putCredential(acctA, rconn, "refresh_token", "rt_1", null);
  sql(`update public.magic_credentials set expires_at = now() - interval '1 minute' where connection_id = '${rconn}' and kind = 'access_token'`);
  await assert.rejects(email.resendAccessToken(acctA), (e: unknown) => e instanceof MagicError && /Reconnect Resend/.test(e.message));
  assert.equal(sql(`select status from public.magic_provider_connections where id = '${rconn}'`), "expired");
  // Reconnect.
  S.refresh = "rt_fresh";
  await email.saveResendAuthorisation({ accountId: acctA, userId: USER_A, tokens: { accessToken: jwt({ sub: "team_kate" }), refreshToken: "rt_fresh", accessExpiresAt: new Date(Date.now() + 900_000), scopes: ["full_access"] }, client: CLIENT });
  assert.equal((await email.resendStatus(acctA)).connected, true);
});

test("external DNS: domain registered once, exact records shown, Magic writes no DNS, verify requested", async () => {
  S.calls.length = 0;
  const v = await email.configureEmail(actor(acctA, USER_A), p1, { region: "eu-west-1", fromName: "Kate's Mail" });
  assert.equal(S.createCalls.length, 1);
  assert.deepEqual(S.createCalls[0], { name: "kate-mail.test", region: "eu-west-1" });
  assert.equal(v.domain, "kate-mail.test");
  assert.equal(v.fromAddress, "hello@kate-mail.test");
  assert.equal(v.fromName, "Kate's Mail");
  assert.equal(v.status, "verifying", "Magic asked Resend to check (not_started → pending)");
  assert.equal(S.verifyCalls, 1);
  const req = v.records.filter((r) => r.required);
  assert.deepEqual(req.map((r) => [r.type, r.host]).sort(), [["MX", "send"], ["TXT", "resend._domainkey"], ["TXT", "send"]]);
  const dmarc = v.records.find((r) => r.purpose === "dmarc")!;
  assert.deepEqual([dmarc.host, dmarc.state], ["_dmarc", "pending"]);
  assert.equal(v.dmarc, "missing");
  assert.equal(S.vCreated.length, 0, "external DNS: Magic never writes records");
  assert.ok(!v.steps.dns, "no DNS step when the domain isn't on Vercel");
  // Repeat: adopts the same Resend domain (by id), no second create, no nagging verify.
  await email.configureEmail(actor(acctA, USER_A), p1, { region: "eu-west-1" });
  assert.equal(S.createCalls.length, 1);
  assert.equal(S.verifyCalls, 1, "verify isn't re-requested within 10 minutes");
  assert.equal(sql(`select count(*) from public.magic_email_configurations where project_id = '${p1}'`), "1");
});

test("the configure_email step waits at DNS pace with a link to the Email page", async () => {
  const plan = planFor("kate-mail.test");
  const ctx = { actor: actor(acctA, USER_A, "system"), project: { id: p1, name: "Kate Mail", setup_plan: plan, primary_domain: "kate-mail.test" } as never, plan, origin: "https://magic.example", step: { id: "s", key: "configure_email" as const, output: {}, approval_id: null, started_at: null }, finishedAt: {} };
  const w = (await STEP_RUNNERS.configure_email(ctx)) as { kind: string; pace?: string; note: string; output?: Record<string, unknown> };
  assert.equal(w.kind, "waiting");
  assert.equal(w.pace, "dns");
  assert.match(w.note, /Add 3 DNS records for kate-mail\.test/);
  assert.equal(w.output?.connect_url, `https://magic.example/magic/projects/${p1}/email`);
});

test("verify tool path (readOnly) refreshes status but changes nothing outside Magic", async () => {
  const before = { verify: S.verifyCalls, created: S.vCreated.length, keys: S.keys.length };
  sql(`update public.magic_email_configurations set steps = steps - 'verify_requested_at' where project_id = '${p1}'`);
  const v = await email.checkEmail(actor(acctA, USER_A), p1, { readOnly: true });
  assert.equal(v.status, "verifying");
  assert.deepEqual({ verify: S.verifyCalls, created: S.vCreated.length, keys: S.keys.length }, before);
});

test("verified: sending-only key for that domain → Vercel secret → sign-in emails via Resend SMTP → one test email", async () => {
  const d = [...S.domains.values()].find((x) => x.name === "kate-mail.test")!;
  d.status = "verified";
  d.records = recordsFor("verified");
  S.dmarc.add("_dmarc.kate-mail.test");
  const v = await email.checkEmail(actor(acctA, USER_A), p1);
  assert.equal(v.status, "verified");
  assert.deepEqual([v.spf, v.dkim, v.dmarc], ["pass", "pass", "pass"]);
  assert.equal(S.keys.length, 1);
  assert.deepEqual(S.keys[0], { name: "Magic Setup - Kate Mail", permission: "sending_access", domain_id: d.id });
  const env = S.envSets.find((e) => e.project === "prj_1")!;
  const key = env.body.find((e) => e.key === "RESEND_API_KEY")!;
  assert.equal(key.type, "sensitive", "the key is a secret Vercel won't show again");
  assert.deepEqual(key.target, ["production", "preview"]);
  assert.match(key.value, /^re_sendingkey1_/);
  assert.equal(env.body.find((e) => e.key === "EMAIL_FROM")!.value, "Kate's Mail <hello@kate-mail.test>");
  assert.equal(S.smtpPatches.length, 1);
  assert.deepEqual(
    { ...S.smtpPatches[0].body, smtp_pass: "…" },
    { smtp_admin_email: "hello@kate-mail.test", smtp_host: "smtp.resend.com", smtp_port: "465", smtp_user: "resend", smtp_pass: "…", smtp_sender_name: "Kate's Mail" }
  );
  assert.match(String(S.smtpPatches[0].body.smtp_pass), /^re_sendingkey1_/);
  assert.equal(S.emails.length, 1);
  assert.match(S.emails[0].auth, /^Bearer re_sendingkey1_/, "the test uses the website's own key, proving it works");
  assert.deepEqual(S.emails[0].body.to, ["owner@kate.test"]);
  assert.equal(S.emails[0].body.from, "Kate's Mail <hello@kate-mail.test>");
  assert.ok(S.emails[0].idem, "idempotency key so a retry can't send twice");
  assert.equal(v.complete, true);
  assert.equal(v.steps.vercel_env?.status, "done");
  assert.match(v.steps.vercel_env?.message ?? "", /next time the website is published/, "no GitHub repo in this test, so no redeploy");
  assert.equal(v.steps.supabase_smtp?.status, "done");
  assert.equal(sql(`select supabase_smtp::text || '|' || (api_key_id is not null)::text from public.magic_email_configurations where project_id = '${p1}'`), "true|true");
  // The key value is only ever in magic_credentials, encrypted.
  assert.ok(!sql(`select row_to_json(e)::text from public.magic_email_configurations e where project_id = '${p1}'`).includes("re_sendingkey"));
  assert.ok(!sql(`select coalesce(string_agg(summary || details::text, ' '), '') from public.magic_operation_logs where account_id = '${acctA}'`).includes("re_sendingkey"));
  // Again: nothing repeats.
  await email.checkEmail(actor(acctA, USER_A), p1);
  assert.deepEqual([S.keys.length, S.envSets.length, S.smtpPatches.length, S.emails.length], [1, 1, 1, 1]);
  // Step completes.
  const plan = planFor("kate-mail.test");
  const ctx = { actor: actor(acctA, USER_A, "system"), project: { id: p1, name: "Kate Mail", setup_plan: plan, primary_domain: "kate-mail.test" } as never, plan, origin: "https://magic.example", step: { id: "s", key: "configure_email" as const, output: {}, approval_id: null, started_at: null }, finishedAt: {} };
  const done = (await STEP_RUNNERS.configure_email(ctx)) as { kind: string; note: string };
  assert.equal(done.kind, "completed");
  assert.match(done.note, /hello@kate-mail\.test/);
});

test("a requested test goes to the person asking (or the owner for Claude), with a fresh idempotency key", async () => {
  await email.sendTestEmail(actor(acctA, USER_A, "claude"), p1);
  assert.equal(S.emails.length, 2);
  assert.deepEqual(S.emails[1].body.to, ["owner@kate.test"]);
  assert.notEqual(S.emails[1].idem, S.emails[0].idem);
});

test("Vercel DNS: records added additively (MX priority, DKIM, DMARC); a different SPF at the same name is never replaced; others' RESEND_API_KEY and SMTP left alone", async () => {
  const v = await email.configureEmail(actor(acctA, USER_A), p2, { fromLocal: "Bookings" });
  assert.equal(v.fromAddress, "bookings@vdns-mail.test");
  const added = S.vCreated.filter((c) => c.zone === "vdns-mail.test").map((c) => [c.body.type, c.body.name, c.body.mxPriority ?? null]);
  assert.deepEqual(added.sort(), [["MX", "send", 10], ["TXT", "_dmarc", null], ["TXT", "resend._domainkey", null]].sort());
  assert.ok(!S.vCreated.some((c) => c.zone === "vdns-mail.test" && String(c.body.value).startsWith("v=spf1")), "existing SPF at send left alone");
  assert.equal(v.steps.dns?.status, "error");
  assert.match(v.lastError ?? "", /already has a different SPF record/);
  // Repeating doesn't add duplicates.
  const n = S.vCreated.length;
  sql(`update public.magic_email_configurations set steps = steps - 'verify_requested_at' where project_id = '${p2}'`);
  await email.checkEmail(actor(acctA, USER_A), p2);
  assert.equal(S.vCreated.length, n);
  // Verified anyway (customer fixed SPF by hand): Vercel already has a RESEND_API_KEY Magic didn't set, and the DB has its own SMTP.
  const d = [...S.domains.values()].find((x) => x.name === "vdns-mail.test")!;
  d.status = "verified";
  d.records = recordsFor("verified");
  const fin = await email.checkEmail(actor(acctA, USER_A), p2);
  assert.equal(fin.steps.vercel_env?.status, "skipped");
  assert.match(fin.steps.vercel_env?.message ?? "", /already has a RESEND_API_KEY/);
  assert.ok(!S.envSets.some((e) => e.project === "prj_2"), "never overwrote someone else's key");
  assert.equal(fin.steps.supabase_smtp?.status, "skipped");
  assert.match(fin.steps.supabase_smtp?.message ?? "", /smtp\.sendgrid\.net/);
  assert.ok(!S.smtpPatches.some((p) => p.ref === "bcdefghijklmnopqrstu"));
  assert.equal(fin.steps.test_email?.status, "done");
});

test("a domain another Resend team owns: plain-English error, nothing recorded", async () => {
  await assert.rejects(email.configureEmail(actor(acctA, USER_A), p3, { domain: "taken-mail.test" }), (e: unknown) => e instanceof MagicError && /Another Resend team/.test(e.message));
  assert.equal(sql(`select count(*) from public.magic_email_configurations where project_id = '${p3}'`), "0");
  await assert.rejects(email.configureEmail(actor(acctA, USER_A), p3), /needs your own domain/);
  await assert.rejects(email.configureEmail(actor(acctA, USER_A), p3, { domain: "x.vercel.app" }), /\.vercel\.app/);
  await assert.rejects(email.configureEmail(actor(acctA, USER_A), p3, { domain: "ok.test", fromLocal: "a b" }), /letters, numbers/);
});

test("a verified domain can't be swapped silently", async () => {
  await assert.rejects(email.configureEmail(actor(acctA, USER_A), p1, { domain: "other.test" }), /already sends from kate-mail\.test/);
});

test("tenant isolation and roles", async () => {
  await assert.rejects(email.getProjectEmail(actor(acctB, USER_B), p1), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  await assert.rejects(email.configureEmail(actor(acctB, USER_B), p1, { domain: "evil.test" }), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  await assert.rejects(email.checkEmail(actor(acctB, USER_B), p1), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  await assert.rejects(email.configureEmail(actor(acctA, USER_A, "user", false), p1), (e: unknown) => e instanceof MagicError && e.code === "forbidden");
  const calls = S.calls.length;
  const ro = await email.checkEmail(actor(acctA, USER_A, "user", false), p1);
  assert.equal(ro.status, "verified");
  assert.equal(S.calls.length, calls, "a viewer's check calls no provider");
  assert.equal((await email.getProjectEmail(actor(acctB, USER_B), sql(`insert into public.magic_projects (account_id, name, slug, status) values ('${acctB}', 'B', 'b-site8', 'active') returning id`))).connected, false, "B doesn't see A's Resend");
});

test("disconnect revokes the grant, forgets tokens, keeps the website's key; remove forgets Magic's record only", async () => {
  await email.disconnectResend(acctA, USER_A, rconn);
  assert.deepEqual(S.revoked.slice(-1), [S.refresh]);
  assert.equal(sql(`select count(*) from public.magic_credentials where connection_id = '${rconn}' and project_id is null`), "0");
  assert.equal(sql(`select count(*) from public.magic_credentials where connection_id = '${rconn}' and kind = 'api_key'`), "2", "websites keep sending");
  assert.equal(sql(`select status from public.magic_provider_connections where id = '${rconn}'`), "revoked");
  const v = await email.removeEmail(actor(acctA, USER_A), p1);
  assert.equal(v.configured, false);
  assert.equal(sql(`select count(*) from public.magic_credentials where project_id = '${p1}' and kind = 'api_key'`), "0");
  assert.ok(!S.calls.some((c) => c.startsWith("DELETE")), "nothing deleted at Resend or Vercel");
});
