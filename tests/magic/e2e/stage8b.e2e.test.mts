// Stage 8b service e2e: DNS snapshot + move prep, record replacement,
// redirects, security audit, configuration snapshots, PITR restore and costs,
// against the throwaway Postgres (fake-postgrest) and in-process fakes of
// Vercel, the Supabase Management API, public DNS and the live website.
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
process.env.MAGIC_RESEND_DISABLED = "1";

const DB = process.env.MAGIC_TEST_DB_URL!;
const sql = (s: string) => execFileSync("psql", [DB, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-c", s]).toString().trim();

const CODES: Record<string, number> = { A: 1, NS: 2, CNAME: 5, MX: 15, TXT: 16, AAAA: 28, CAA: 257 };
const NOW = Math.floor(Date.now() / 1000);
type ZRec = { id: string; name: string; type: string; value: string; mxPriority?: number };
const S = {
  dns: new Map<string, string[]>([
    ["kate.example|NS", ["ns1.registrar.test.", "ns2.registrar.test."]],
    ["kate.example|A", ["76.76.21.21"]],
    ["kate.example|MX", ["10 mx.mailhost.test."]],
    ["kate.example|TXT", ['"v=spf1 include:mailhost.test ~all"', '"google-site-verification=abc"']],
    ["www.kate.example|CNAME", ["cname.vercel-dns.com."]],
    ["www.kate.example|A", ["76.76.21.21"]], // follows the CNAME: must not be copied
    ["_dmarc.kate.example|TXT", ['"v=DMARC1; p=none"']],
    ["resend._domainkey.kate.example|TXT", ['"p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCB"']],
  ]),
  domainInAccount: false,
  zone: [{ id: "rec_existing", name: "", type: "TXT", value: "google-site-verification=abc" }] as ZRec[],
  created: [] as Record<string, unknown>[],
  patched: [] as { id: string; body: Record<string, unknown> }[],
  deleted: [] as string[],
  domainPatches: [] as { host: string; body: Record<string, unknown> }[],
  adds: [] as unknown[],
  envs: [
    { key: "NEXT_PUBLIC_SUPABASE_ANON_KEY", type: "encrypted", target: ["production"] },
    { key: "NEXT_PUBLIC_STRIPE_SECRET", type: "encrypted", target: ["production"] },
    { key: "SUPABASE_SERVICE_ROLE_KEY", type: "encrypted", target: ["production"] },
  ],
  advisorStatus: 200,
  authStatus: 200,
  pitr: [] as unknown[],
  billingStatus: 200,
  calls: [] as string[],
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const method = (init?.method ?? "GET").toUpperCase();
  let body: any;
  try {
    body = init?.body ? JSON.parse(String(init.body)) : undefined;
  } catch {
    body = undefined;
  }
  if (url.hostname === "dns.google") {
    const name = url.searchParams.get("name")!;
    const type = url.searchParams.get("type")!;
    const data = S.dns.get(`${name}|${type}`) ?? [];
    return json(200, { Status: 0, Answer: data.map((d) => ({ name, type: CODES[type], TTL: 300, data: d })) });
  }
  if (url.hostname === "kate.example" || url.hostname.endsWith(".vercel.app")) {
    S.calls.push(`SITE ${url.hostname}`);
    return new Response("site", { status: 200, headers: { "x-content-type-options": "nosniff", "x-frame-options": "DENY" } });
  }
  if (url.hostname === "api.vercel.com") {
    S.calls.push(`${method} ${url.pathname}`);
    const path = url.pathname;
    if (path === "/v2/oauth/access_token") return json(200, { access_token: `vca_${"x".repeat(24)}`, token_type: "Bearer", expires_in: 3600, team_id: "team_1" });
    if (path === "/v5/domains/kate.example" && method === "GET") {
      if (!S.domainInAccount) return json(404, { error: { code: "not_found", message: "no" } });
      return json(200, { domain: { name: "kate.example", serviceType: "external", intendedNameservers: ["ns1.vercel-dns.com", "ns2.vercel-dns.com"], boughtAt: null } });
    }
    if (path === "/v7/domains" && method === "POST") {
      assert.deepEqual(body, { method: "add", name: "kate.example", zone: true });
      S.adds.push(body);
      S.domainInAccount = true;
      return json(200, { domain: { name: "kate.example" } });
    }
    if (path === "/v5/domains/kate.example/records" && method === "GET") return json(200, { records: S.zone, pagination: { count: S.zone.length, next: null } });
    if (path === "/v2/domains/kate.example/records" && method === "POST") {
      S.created.push(body);
      const id = `rec_${S.created.length}`;
      S.zone.push({ id, name: body.name, type: body.type, value: body.value });
      return json(200, { uid: id });
    }
    let m = /^\/v1\/domains\/records\/(rec_\w+)$/.exec(path);
    if (m && method === "PATCH") {
      S.patched.push({ id: m[1], body });
      const r = S.zone.find((z) => z.id === m![1])!;
      Object.assign(r, { type: body.type, value: body.value });
      return json(200, { id: m[1] });
    }
    m = /^\/v2\/domains\/kate\.example\/records\/(rec_\w+)$/.exec(path);
    if (m && method === "DELETE") {
      S.deleted.push(m[1]);
      S.zone = S.zone.filter((z) => z.id !== m![1]);
      return json(200, {});
    }
    m = /^\/v9\/projects\/prj_1\/domains\/([a-z.]+)$/.exec(path);
    if (m && method === "PATCH") {
      S.domainPatches.push({ host: m[1], body });
      return json(200, { name: m[1], ...body });
    }
    if (path === "/v9/projects/prj_1") return json(200, { id: "prj_1", name: "kate-site", ssoProtection: null, passwordProtection: null, targets: { production: { alias: ["kate-site.vercel.app"] } } });
    if (path === "/v10/projects/prj_1/env") return json(200, { envs: S.envs });
    if (path === "/v6/deployments") return json(200, { deployments: [{ uid: "dpl_live", readyState: "READY", target: "production", created: Date.now() - 60_000, meta: {}, url: "kate-x.vercel.app" }] });
    if (path === "/v1/billing/charges") {
      assert.ok(url.searchParams.get("from") && url.searchParams.get("to"));
      if (S.billingStatus !== 200) return json(S.billingStatus, { error: { code: "forbidden", message: "Not allowed" } });
      const lines = [
        { BilledCost: 4.5, ServiceName: "Function Invocations", Tags: { ProjectId: "prj_1" } },
        { BilledCost: 1.25, ServiceName: "Fast Data Transfer", Tags: { ProjectId: "prj_1" } },
        { BilledCost: 20, ServiceName: "Pro Plan" },
      ];
      return new Response(lines.map((l) => JSON.stringify(l)).join("\n"), { status: 200, headers: { "content-type": "application/jsonl" } });
    }
    return json(404, { error: { code: "not_found", message: `fake vercel ${method} ${path}` } });
  }
  if (url.hostname === "api.supabase.com") {
    S.calls.push(`${method} ${url.pathname}`);
    const p = url.pathname;
    if (p === "/v1/organizations/kate-org") return json(200, { id: "kate-org", name: "Kate org", plan: "pro" });
    let m = /^\/v1\/projects\/([a-z]{20})\/advisors\/security$/.exec(p);
    if (m) return S.advisorStatus === 200 ? json(200, { lints: [{ name: "auth_otp_long_expiry", title: "Auth OTP long expiry", level: "WARN", description: "OTP expiry is long.", detail: "", remediation: "Shorten it." }] }) : json(S.advisorStatus, { message: "x" });
    m = /^\/v1\/projects\/([a-z]{20})\/config\/auth$/.exec(p);
    if (m) return S.authStatus === 200 ? json(200, { mailer_autoconfirm: true, password_min_length: 10, password_hibp_enabled: true, site_url: "https://kate.example" }) : json(S.authStatus, { message: "x" });
    m = /^\/v1\/projects\/([a-z]{20})\/database\/query\/read-only$/.exec(p);
    if (m) return json(201, [{ name: "bookings", rls_enabled: true, columns: [{ name: "id", type: "uuid", nullable: false }], policies: [{ name: "own", command: "SELECT", roles: ["authenticated"], using: "auth.uid() = user_id", check: null }] }]);
    m = /^\/v1\/projects\/([a-z]{20})\/database\/backups$/.exec(p);
    if (m) return json(200, { region: "eu-west-2", walg_enabled: true, pitr_enabled: true, backups: [], physical_backup_data: { earliest_physical_backup_date_unix: NOW - 7 * 86400, latest_physical_backup_date_unix: NOW - 60 } });
    m = /^\/v1\/projects\/([a-z]{20})\/database\/backups\/restore-pitr$/.exec(p);
    if (m && method === "POST") {
      S.pitr.push(body);
      return json(201, {});
    }
    return json(404, { message: `fake supabase ${method} ${p}` });
  }
  return realFetch(input, init);
}) as typeof fetch;

const dns = await import("@/lib/magic/server/dns");
const security = await import("@/lib/magic/server/security");
const backups = await import("@/lib/magic/server/backups");
const costs = await import("@/lib/magic/server/costs");
const creds = await import("@/lib/magic/server/credentials");
const { approveAndRun } = await import("@/lib/magic/server/approval-run");
const { createAdminClient } = await import("@/lib/supabase/admin");
const { MagicError } = await import("@/lib/magic/server/projects");

const USER_A = "00000000-0000-0000-0000-00000000f9a1";
const USER_B = "00000000-0000-0000-0000-00000000f9b1";
let acctA = "", acctB = "", p1 = "", vconn = "";
const actor = (accountId: string, userId: string, via: "user" | "claude" | "system" = "user", canWrite = true) => ({ accountId, userId, supabase: createAdminClient(), plan: {} as never, canWrite, via });
const providerWrites = (from: number) => S.calls.slice(from).filter((c) => /^(POST|PATCH|PUT|DELETE) /.test(c) && !c.includes("/oauth/access_token") && !c.includes("/query/read-only"));

test("seed: a live website on Vercel with a database and kate.example (+ www redirect)", async () => {
  sql(`insert into auth.users (id, email) values ('${USER_A}', 'a@s8b.test'), ('${USER_B}', 'b@s8b.test') on conflict do nothing`);
  acctA = sql(`select public.magic_ensure_account('${USER_A}', 'S8B A')`);
  acctB = sql(`select public.magic_ensure_account('${USER_B}', 'S8B B')`);
  vconn = sql(`insert into public.magic_provider_connections (account_id, provider, status, external_account_id, external_account_name, metadata, connected_at) values ('${acctA}', 'vercel', 'connected', 'icfg_s8b', 'Kate', '{"team_id":"team_1","kind":"team"}', now()) returning id`);
  const sconn = sql(`insert into public.magic_provider_connections (account_id, provider, status, external_account_id, external_account_name, metadata, connected_at) values ('${acctA}', 'supabase', 'connected', 'kate-org', 'Kate org', '{}', now()) returning id`);
  await creds.putCredential(acctA, sconn, "access_token", ["sbp", "oauth", "token", "x".repeat(16)].join("_"), new Date(Date.now() + 3600_000));
  p1 = sql(`insert into public.magic_projects (account_id, name, slug, status, live_url, primary_domain) values ('${acctA}', 'Kate Site', 'kate-site', 'active', 'https://kate-site.vercel.app', 'kate.example') returning id`);
  sql(`insert into public.magic_provider_resources (account_id, project_id, connection_id, provider, resource_type, external_id, external_name, status, metadata) values ('${acctA}', '${p1}', '${vconn}', 'vercel', 'project', 'prj_1', 'kate-site', 'active', '{}')`);
  sql(`insert into public.magic_provider_resources (account_id, project_id, connection_id, provider, resource_type, external_id, external_name, status, metadata) values ('${acctA}', '${p1}', '${sconn}', 'supabase', 'supabase_project', 'abcdefghijklmnopqrst', 'kate-db', 'active', '{"organization_slug":"kate-org","steps":{"keys":{"status":"done"},"starter_tables":{"status":"done"}}}')`);
  sql(`insert into public.magic_domains (account_id, project_id, hostname, is_apex, is_canonical, workflow, ssl_status, verification_status, connection_id, vercel_project_id) values
    ('${acctA}', '${p1}', 'kate.example', true, true, 'external_dns', 'issued', 'verified', '${vconn}', 'prj_1'),
    ('${acctA}', '${p1}', 'www.kate.example', false, false, 'external_dns', 'issued', 'verified', '${vconn}', 'prj_1')`);
  sql(`update public.magic_domains set redirect_to = 'kate.example', redirect_status_code = 308 where hostname = 'www.kate.example' and project_id = '${p1}'`);
  sql(`insert into public.magic_projects (account_id, name, slug, status) values ('${acctB}', 'Bo', 'bo-s8b', 'active')`);
});

test("nameserver plan: snapshot saved, email records copied, connected addresses skipped, nothing changed", async () => {
  const before = S.calls.length;
  const p = await dns.planNameserverMove(actor(acctA, USER_A, "claude", false), p1);
  assert.deepEqual(providerWrites(before), []);
  assert.equal(p.onVercelDns, false);
  assert.ok(p.plan);
  const copy = p.plan!.copy.map((r) => `${r.type} ${r.name}`).sort();
  assert.deepEqual(copy, ["MX ", "TXT ", "TXT ", "TXT _dmarc", "TXT resend._domainkey"]);
  assert.ok(!p.plan!.copy.some((r) => r.name === "www"), "www (connected, and a CNAME) isn't copied");
  assert.ok(p.plan!.skipped.some((s) => s.record.type === "NS"));
  assert.ok(p.plan!.skipped.some((s) => s.record.type === "A" && s.record.name === ""));
  assert.ok(!p.snapshot!.records.some((r) => r.type === "A" && r.name === "www"), "A records behind a CNAME are dropped");
  assert.equal(p.plan!.emailRecords, 4);
  assert.equal(sql(`select count(*) from public.magic_dns_snapshots where account_id = '${acctA}' and reason = 'pre_migration' and source = 'public_dns'`), "1");
});

test("DNS move prep: approval only; Claude can't approve; copies missing records, never replaces", async () => {
  await assert.rejects(dns.requestDnsZonePrep(actor(acctA, USER_A, "claude", false), p1), (e: unknown) => e instanceof MagicError && e.code === "forbidden");
  const before = S.calls.length;
  const { approval, plan } = await dns.requestDnsZonePrep(actor(acctA, USER_A, "claude"), p1);
  assert.deepEqual(providerWrites(before), [], "asking changes nothing");
  assert.equal(approval.action, "vercel.prepare_dns_zone");
  assert.equal(plan.copy.length, 5);
  await assert.rejects(approveAndRun(actor(acctA, USER_A, "claude"), approval.id, String(approval.plan.fingerprint)), /Only a person/);
  const { result } = await approveAndRun(actor(acctA, USER_A), approval.id, String(approval.plan.fingerprint));
  assert.equal(S.adds.length, 1, "domain added to Vercel DNS once");
  assert.equal(result.created, 4);
  assert.equal(result.existing, 1, "the verification TXT already on Vercel was left alone");
  assert.deepEqual(result.nameservers, ["ns1.vercel-dns.com", "ns2.vercel-dns.com"]);
  const mx = S.created.find((c) => c.type === "MX")!;
  assert.equal(mx.mxPriority, 10);
  assert.equal(S.patched.length + S.deleted.length, 0, "nothing replaced or deleted");
  assert.equal(sql(`select count(*) from public.magic_dns_snapshots where account_id = '${acctA}' and reason = 'post_change' and source = 'vercel_api'`), "1");
  assert.equal(sql(`select count(*) from public.magic_operation_logs where project_id = '${p1}' and action = 'dns.zone_prepared'`), "1");
});

test("after the move: a lost DMARC record is caught as critical", async () => {
  S.dns.set("kate.example|NS", ["ns1.vercel-dns.com.", "ns2.vercel-dns.com."]);
  S.dns.delete("_dmarc.kate.example|TXT");
  const p = await dns.planNameserverMove(actor(acctA, USER_A), p1);
  assert.equal(p.onVercelDns, true);
  assert.ok(p.check);
  assert.deepEqual(p.check!.missing.map((r) => `${r.type} ${r.name}`), ["TXT _dmarc"]);
  assert.equal(p.check!.critical.length, 1);
  await assert.rejects(dns.requestDnsZonePrep(actor(acctA, USER_A), p1), /already uses Vercel's nameservers/);
  S.dns.set("_dmarc.kate.example|TXT", ['"v=DMARC1; p=none"']);
});

test("record replacement: snapshot first, stale plans refused, approved fix updates + deletes exactly", async () => {
  sql(`update public.magic_domains set workflow = 'vercel_dns', instructions = '[{"type":"A","host":"@","fqdn":"kate.example","value":"76.76.21.21","purpose":"x"}]' where project_id = '${p1}' and hostname = 'kate.example'`);
  S.zone.push({ id: "rec_old1", name: "", type: "A", value: "1.2.3.4" }, { id: "rec_old2", name: "", type: "A", value: "1.2.3.5" });
  const { conflicts } = await dns.listDnsConflicts(actor(acctA, USER_A), p1);
  assert.deepEqual(conflicts.map((c) => c.existing.id), ["rec_old1", "rec_old2"]);
  const first = await dns.requestRecordFix(actor(acctA, USER_A, "claude"), p1);
  assert.deepEqual(first.fixes.map((f) => f.action), ["update", "delete"]);
  assert.equal(sql(`select count(*) from public.magic_dns_snapshots where account_id = '${acctA}' and reason = 'pre_change'`), "1");
  // Someone edits the record on Vercel before the approval.
  S.zone.find((z) => z.id === "rec_old1")!.value = "9.9.9.9";
  await assert.rejects(approveAndRun(actor(acctA, USER_A), first.approval.id, String(first.approval.plan.fingerprint)), /changed on Vercel/);
  assert.equal(S.patched.length + S.deleted.length, 0, "no change for a stale plan");
  const again = await dns.requestRecordFix(actor(acctA, USER_A), p1);
  await approveAndRun(actor(acctA, USER_A), again.approval.id, String(again.approval.plan.fingerprint));
  assert.deepEqual(S.patched.map((p) => [p.id, p.body.type, p.body.value]), [["rec_old1", "A", "76.76.21.21"]]);
  assert.deepEqual(S.deleted, ["rec_old2"]);
  assert.deepEqual((await dns.listDnsConflicts(actor(acctA, USER_A), p1)).conflicts, []);
  await assert.rejects(dns.requestRecordFix(actor(acctA, USER_A), p1), /No records are in the way/);
});

test("redirects: approval; main address first so there's never a loop; Magic's records follow", async () => {
  await assert.rejects(dns.requestRedirects(actor(acctA, USER_A), p1, { primary: "kate.example" }), /already the main address/);
  await assert.rejects(dns.requestRedirects(actor(acctA, USER_A), p1, { primary: "evil.example" }), /connected domains/);
  const { approval } = await dns.requestRedirects(actor(acctA, USER_A, "claude"), p1, { primary: "www.kate.example" });
  assert.equal(S.domainPatches.length, 0);
  await approveAndRun(actor(acctA, USER_A), approval.id, String(approval.plan.fingerprint));
  assert.deepEqual(S.domainPatches, [
    { host: "www.kate.example", body: { redirect: null, redirectStatusCode: null } },
    { host: "kate.example", body: { redirect: "www.kate.example", redirectStatusCode: 308 } },
  ]);
  assert.equal(sql(`select hostname from public.magic_domains where project_id = '${p1}' and is_canonical`), "www.kate.example");
  assert.equal(sql(`select redirect_to from public.magic_domains where project_id = '${p1}' and hostname = 'kate.example'`), "www.kate.example");
  assert.equal(sql(`select primary_domain from public.magic_projects where id = '${p1}'`), "www.kate.example");
  // Put it back for the audit below.
  sql(`update public.magic_projects set primary_domain = 'kate.example' where id = '${p1}'`);
  sql(`update public.magic_domains set is_canonical = (hostname = 'kate.example') where project_id = '${p1}'`);
});

test("security audit: findings recorded per source; unknown sources keep their findings; fixes resolve", async () => {
  const before = S.calls.length;
  const a = await security.runSecurityAudit(actor(acctA, USER_A, "claude", false), p1);
  assert.deepEqual(providerWrites(before), [], "an audit changes nothing");
  const codes = a.findings.map((f) => f.code).sort();
  for (const c of ["vercel.public_secret_env", "vercel.previews_unprotected", "sb.lint.auth_otp_long_expiry", "sb.auth_autoconfirm", "web.no_hsts", "web.no_referrer_policy"]) assert.ok(codes.includes(c), c);
  assert.ok(!codes.includes("web.no_nosniff") && !codes.includes("web.no_frame_protection"));
  assert.equal(a.findings[0].severity, "high", "worst first");
  const src = new Map(a.sources.map((s) => [s.key, s.status]));
  assert.equal(src.get("github"), "skipped");
  assert.equal(src.get("database"), "checked");
  assert.equal(sql(`select count(*) from public.magic_security_findings where project_id = '${p1}' and status = 'open' and code like 'vercel.%'`), "2");
  // Supabase can't be read: its findings must stay open.
  S.advisorStatus = 500;
  S.authStatus = 500;
  // The exposed secret is fixed.
  S.envs = S.envs.filter((e) => e.key !== "NEXT_PUBLIC_STRIPE_SECRET");
  const b = await security.runSecurityAudit(actor(acctA, USER_A), p1);
  assert.equal(new Map(b.sources.map((s) => [s.key, s.status])).get("supabase"), "unknown");
  assert.equal(sql(`select status from public.magic_security_findings where project_id = '${p1}' and code = 'vercel.public_secret_env' order by detected_at desc limit 1`), "resolved");
  assert.equal(sql(`select count(*) from public.magic_security_findings where project_id = '${p1}' and status = 'open' and code like 'sb.%'`), "2", "unchecked source's findings untouched");
  assert.equal(sql(`select count(*) from public.magic_security_findings where project_id = '${p1}' and status = 'open' and code = 'vercel.previews_unprotected'`), "1", "no duplicate open finding");
  S.advisorStatus = 200;
  S.authStatus = 200;
});

test("configuration snapshot: no setting values, parts recorded, compare shows what changed", async () => {
  await assert.rejects(backups.createConfigSnapshot(actor(acctA, USER_A, "claude", false), p1), (e: unknown) => e instanceof MagicError && e.code === "forbidden");
  const b = await backups.createConfigSnapshot(actor(acctA, USER_A, "claude"), p1);
  assert.equal(b.status, "completed");
  const parts = Object.fromEntries(b.parts.map((p) => [p.key, p.status]));
  assert.deepEqual(parts, { domains: "saved", dns: "saved", env: "saved", production: "saved", code: "skipped", database: "saved" });
  const details = sql(`select details::text from public.magic_backups where id = '${b.id}'`);
  assert.ok(details.includes("SUPABASE_SERVICE_ROLE_KEY") && !/"value"\s*:\s*"[^"]*sbp_/.test(details), "names only");
  // A setting and a table disappear.
  S.envs = S.envs.filter((e) => e.key !== "SUPABASE_SERVICE_ROLE_KEY");
  const r = await backups.planRestore(actor(acctA, USER_A), p1, { snapshotId: b.id });
  assert.deepEqual(r.snapshot!.diff.envMissing, ["SUPABASE_SERVICE_ROLE_KEY"]);
  const cfg = r.options.find((o) => o.key === "configuration")!;
  assert.equal(cfg.how, "manual");
  assert.ok(cfg.steps.some((s) => s.includes("SUPABASE_SERVICE_ROLE_KEY")));
  assert.ok(r.options.some((o) => o.key === "database_pitr" && o.how === "approval"));
  const list = await backups.listBackups(actor(acctA, USER_A), p1);
  assert.equal(list.snapshots.length, 1);
  assert.equal(list.database!.plan, "pro");
  assert.equal(list.database!.pitrEnabled, true);
});

test("PITR: window enforced; approval only; approved restore calls Supabase once with the exact time", async () => {
  await assert.rejects(backups.requestPitrRestore(actor(acctA, USER_A), p1, { targetUnix: NOW - 30 * 86400 }), /outside the database's recovery window/);
  const target = NOW - 3600;
  const { approval } = await backups.requestPitrRestore(actor(acctA, USER_A, "claude"), p1, { targetUnix: target });
  assert.equal(approval.risk, "high");
  assert.ok((approval.plan.warnings as string[]).some((w) => /permanently lost/.test(w)));
  assert.deepEqual(S.pitr, []);
  await assert.rejects(approveAndRun(actor(acctA, USER_A, "claude"), approval.id, String(approval.plan.fingerprint)), /Only a person/);
  await approveAndRun(actor(acctA, USER_A), approval.id, String(approval.plan.fingerprint));
  assert.deepEqual(S.pitr, [{ recovery_time_target_unix: target }]);
  assert.equal(sql(`select count(*) from public.magic_operation_logs where project_id = '${p1}' and action = 'supabase.restore_pitr'`), "1");
});

test("costs: Vercel's reported charges for this project only; plan names; billing refusal is honest", async () => {
  const c = await costs.getCosts(actor(acctA, USER_A), p1);
  const v = c.items.find((i) => i.provider === "vercel")!;
  assert.equal(v.kind, "known");
  assert.equal(v.amount, 5.75);
  assert.match(v.detail, /\$25\.75/);
  assert.equal(c.knownTotal!.amount, 5.75);
  const s = c.items.find((i) => i.provider === "supabase")!;
  assert.equal(s.kind, "plan");
  assert.match(s.detail, /Pro plan/);
  assert.equal(s.amount, null, "no invented Supabase figure");
  S.billingStatus = 403;
  const c2 = await costs.getCosts(actor(acctA, USER_A), p1);
  assert.equal(c2.items.find((i) => i.provider === "vercel")!.kind, "none");
  assert.equal(c2.knownTotal, null);
});

test("tenant isolation: another account can't see or touch any of it", async () => {
  const b = actor(acctB, USER_B);
  const nf = (e: unknown) => e instanceof MagicError && e.code === "not_found";
  await assert.rejects(dns.planNameserverMove(b, p1), nf);
  await assert.rejects(dns.requestDnsZonePrep(b, p1), nf);
  await assert.rejects(dns.requestRedirects(b, p1, { primary: "kate.example" }), nf);
  await assert.rejects(dns.listDnsSnapshots(b, p1), nf);
  await assert.rejects(security.runSecurityAudit(b, p1), nf);
  await assert.rejects(backups.createConfigSnapshot(b, p1), nf);
  await assert.rejects(backups.listBackups(b, p1), nf);
  await assert.rejects(backups.planRestore(b, p1), nf);
  await assert.rejects(backups.requestPitrRestore(b, p1, { targetUnix: NOW - 3600 }), nf);
  await assert.rejects(costs.getCosts(b, p1), nf);
});
