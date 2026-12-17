// Stage 5 service-level e2e: lib/magic/server/{supabase,approvals,approval-run}.ts
// against the throwaway Postgres (through fake-postgrest) and in-process fake
// Supabase Management API + Vercel API.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";

process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-role";
process.env.MAGIC_ENCRYPTION_KEY = randomBytes(32).toString("base64");
process.env.MAGIC_SUPABASE_OAUTH_CLIENT_ID = "sb-client";
process.env.MAGIC_SUPABASE_OAUTH_CLIENT_SECRET = "sb-secret";
process.env.MAGIC_VERCEL_INTEGRATION_SLUG = "magic-setup";
process.env.MAGIC_VERCEL_CLIENT_ID = "oac_test";
process.env.MAGIC_VERCEL_CLIENT_SECRET = "vercel-client-secret";

const DB = process.env.MAGIC_TEST_DB_URL!;
const sql = (s: string) => execFileSync("psql", [DB, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-c", s]).toString().trim();

const REF = "abcdefghijklmnopqrst";
type SbProj = { ref: string; name: string; organization_slug: string; region: string; status: string; db_pass: string };
const s = {
  plan: "free",
  projects: [] as SbProj[],
  calls: [] as string[],
  tokenGrants: [] as string[],
  refreshCount: 0,
  refreshRotates: true,
  migrations: [] as { name: string; query: string }[],
  authPatches: [] as Record<string, unknown>[],
  quotaOnCreate: false,
  revoked: 0,
  readOnlyRows: [] as unknown[],
  env: [] as { key: string; value: string; type: string }[],
  deployments: 0,
};
const json = (status: number, body: unknown) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const method = (init?.method ?? "GET").toUpperCase();
  const path = url.pathname;
  if (url.hostname === "api.vercel.com") {
    if (path === "/v2/oauth/access_token") return json(200, { access_token: "vca_" + "x".repeat(24), token_type: "Bearer", expires_in: 3600, team_id: null });
    const m = /^\/v10\/projects\/([^/]+)\/env$/.exec(path);
    if (m && method === "POST") {
      s.env.push(...JSON.parse(String(init!.body)));
      return json(200, { created: [] });
    }
    if (path === "/v13/deployments" && method === "POST") {
      s.deployments++;
      return json(200, { uid: `dpl_${s.deployments}`, id: `dpl_${s.deployments}`, readyState: "QUEUED", target: "production", created: Date.now(), url: "x.vercel.app" });
    }
    return json(404, { error: { code: "not_found", message: `fake vercel: ${method} ${path}` } });
  }
  if (url.hostname !== "api.supabase.com") return realFetch(input, init);
  s.calls.push(`${method} ${path}`);
  if (path === "/v1/oauth/token") {
    const b = new URLSearchParams(String(init!.body));
    assert.match(String(new Headers(init!.headers).get("authorization")), /^Basic /);
    s.tokenGrants.push(b.get("grant_type")!);
    if (b.get("grant_type") === "refresh_token") {
      s.refreshCount++;
      if (b.get("refresh_token") === "dead") return json(400, { error: "invalid_grant" });
      return json(200, { access_token: `sbat_r${s.refreshCount}`, expires_in: 3600, ...(s.refreshRotates ? { refresh_token: `ref_${s.refreshCount}` } : {}) });
    }
    return json(200, { access_token: "sbat_first", refresh_token: "ref_0", expires_in: 3600, token_type: "Bearer", project_refs: null });
  }
  if (path === "/v1/oauth/revoke") {
    s.revoked++;
    return json(204, null);
  }
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  if (!auth.startsWith("Bearer sbat_")) return json(401, { message: "Unauthorized" });
  if (path === "/v1/organizations") return json(200, [{ id: "kate-org", name: "Kate's Org" }]);
  if (path === "/v1/organizations/kate-org") return json(200, { id: "kate-org", name: "Kate's Org", plan: s.plan });
  if (path === "/v1/projects" && method === "GET") return json(200, s.projects.map(({ db_pass: _p, ...p }) => p));
  if (path === "/v1/projects" && method === "POST") {
    const b = JSON.parse(String(init!.body));
    if (s.quotaOnCreate) return json(400, { message: "The following organization members have reached their maximum limits for the number of active free projects" });
    assert.ok(b.db_pass.length >= 30, "strong password sent");
    assert.equal(b.organization_slug, "kate-org");
    const p = { ref: REF, name: b.name, organization_slug: b.organization_slug, region: "eu-west-2", status: "COMING_UP", db_pass: b.db_pass };
    s.projects.push(p);
    return json(201, { ...p, db_pass: undefined });
  }
  let m = /^\/v1\/projects\/([a-z0-9]{20})$/.exec(path);
  if (m) {
    const p = s.projects.find((x) => x.ref === m![1]);
    return p ? json(200, { ...p, db_pass: undefined }) : json(404, { message: "not found" });
  }
  m = /^\/v1\/projects\/([a-z0-9]{20})\/api-keys$/.exec(path);
  if (m) {
    assert.equal(url.searchParams.get("reveal"), "true");
    return json(200, [
      { name: "default", type: "secret", api_key: "sb_secret_NEVERCOPY" },
      { name: "default", type: "publishable", api_key: "sb_publishable_ok" },
      { name: "service_role", type: "legacy", api_key: "eyJ.service.NEVERCOPY" },
    ]);
  }
  m = /^\/v1\/projects\/([a-z0-9]{20})\/config\/auth$/.exec(path);
  if (m && method === "PATCH") {
    s.authPatches.push(JSON.parse(String(init!.body)));
    return json(200, {});
  }
  m = /^\/v1\/projects\/([a-z0-9]{20})\/database\/migrations$/.exec(path);
  if (m && method === "POST") {
    s.migrations.push(JSON.parse(String(init!.body)));
    return json(200, {});
  }
  m = /^\/v1\/projects\/([a-z0-9]{20})\/database\/query\/read-only$/.exec(path);
  if (m && method === "POST") return json(201, s.readOnlyRows);
  return json(404, { message: `fake supabase: unhandled ${method} ${path}` });
}) as typeof fetch;

const sb = await import("@/lib/magic/server/supabase");
const ap = await import("@/lib/magic/server/approvals");
const run = await import("@/lib/magic/server/approval-run");
const { createAdminClient } = await import("@/lib/supabase/admin");
const { MagicError } = await import("@/lib/magic/server/projects");
const { inferSetupPlan } = await import("@/lib/magic/requirements");
const { exchangeSupabaseCode } = await import("@/lib/magic/providers/supabase/oauth");

const USER_A = "00000000-0000-0000-0000-00000000e5a1";
const USER_B = "00000000-0000-0000-0000-00000000e5b1";
let acctA = "", acctB = "", projectA = "", connA = "";
const actor = (accountId: string, userId: string, via: "user" | "claude" = "user", canWrite = true) => ({ accountId, userId, supabase: createAdminClient(), plan: {} as never, canWrite, via });

test("seed: account with a website that needs sign-ups, on Vercel and GitHub", () => {
  sql(`insert into auth.users (id, email) values ('${USER_A}', 'a5@e2e.test'), ('${USER_B}', 'b5@e2e.test') on conflict do nothing`);
  acctA = sql(`select public.magic_ensure_account('${USER_A}', 'A Co')`);
  acctB = sql(`select public.magic_ensure_account('${USER_B}', 'B Co')`);
  const plan = inferSetupPlan({ siteType: "booking", needsAccounts: "yes", needsEmail: "no", needsPayments: "no", hasDomain: "no" });
  assert.ok(plan.features.auth, "plan needs auth");
  const pj = JSON.stringify(plan).replace(/'/g, "''");
  projectA = sql(`insert into public.magic_projects (account_id, name, slug, status, setup_plan, live_url) values ('${acctA}', 'Kate Bookings', 'kate-bookings', 'planned', '${pj}'::jsonb, 'https://kate-bookings.vercel.app') returning id`);
  const vconn = sql(`insert into public.magic_provider_connections (account_id, provider, status, external_account_id, external_account_name, metadata, connected_at) values ('${acctA}', 'vercel', 'connected', 'icfg_kate', 'Kate', '{"team_id":null,"kind":"personal"}', now()) returning id`);
  sql(`insert into public.magic_provider_resources (account_id, project_id, provider, resource_type, external_id, external_name, status, metadata) values ('${acctA}', '${projectA}', 'github', 'repository', '7000', 'kate/kate-bookings', 'active', '{"default_branch":"main"}')`);
  sql(`insert into public.magic_provider_resources (account_id, project_id, connection_id, provider, resource_type, external_id, external_name, status, metadata) values ('${acctA}', '${projectA}', '${vconn}', 'vercel', 'project', 'prj_kate', 'kate-bookings', 'active', '{}')`);
});

test("OAuth: code exchange + save finds the granted organization, stores tokens encrypted", async () => {
  const tokens = await exchangeSupabaseCode({ clientId: "sb-client", clientSecret: "sb-secret" }, { code: "code1", redirectUri: "https://x.test/cb", codeVerifier: "v".repeat(50) });
  const r = await sb.saveSupabaseAuthorisation({ accountId: acctA, userId: USER_A, tokens });
  connA = r.connectionId;
  assert.equal(r.name, "Kate's Org");
  assert.equal(sql(`select external_account_id from public.magic_provider_connections where id = '${connA}'`), "kate-org");
  const cts = sql(`select string_agg(ciphertext, ',') from public.magic_credentials where connection_id = '${connA}'`);
  assert.ok(!cts.includes("sbat_") && !cts.includes("ref_0"), "tokens encrypted at rest");
  // Same org, another workspace: allowed (their own grant).
  const r2 = await sb.saveSupabaseAuthorisation({ accountId: acctB, userId: USER_B, tokens });
  assert.notEqual(r2.connectionId, connA);
});

test("token renewal: expired access token is refreshed once; rotated refresh token is stored", async () => {
  sql(`update public.magic_credentials set expires_at = now() - interval '1 minute' where connection_id = '${connA}' and kind = 'access_token'`);
  s.refreshCount = 0;
  const [a, b] = await Promise.all([sb.supabaseAccessToken(acctA), sb.supabaseAccessToken(acctA)]);
  assert.equal(s.refreshCount, 1, "only one renewal under the lease");
  assert.equal(a.token, "sbat_r1");
  assert.equal(b.token, "sbat_r1");
  // Next renewal uses the rotated refresh token (ref_1).
  sql(`update public.magic_credentials set expires_at = now() - interval '1 minute' where connection_id = '${connA}' and kind = 'access_token'`);
  s.refreshRotates = false;
  const c = await sb.supabaseAccessToken(acctA);
  assert.equal(c.token, "sbat_r2");
  s.refreshRotates = true;
});

test("plan: free org shows free-plan notes; blocked when two free projects are active", async () => {
  const p = await sb.planDatabase(actor(acctA, USER_A), projectA);
  assert.equal(p.free, true);
  assert.equal(p.projectName, "kate-bookings");
  assert.equal(p.blocked, null);
  assert.ok(p.baseline.some((b) => b.name === "magic_profiles"));
  assert.ok(p.steps.some((x) => /Vercel settings/.test(x)));
  s.projects.push({ ref: "zzzzzzzzzzzzzzzzzzz1", name: "other1", organization_slug: "kate-org", region: "x", status: "ACTIVE_HEALTHY", db_pass: "" }, { ref: "zzzzzzzzzzzzzzzzzzz2", name: "other2", organization_slug: "kate-org", region: "x", status: "ACTIVE_HEALTHY", db_pass: "" });
  const blocked = await sb.planDatabase(actor(acctA, USER_A), projectA);
  assert.match(String(blocked.blocked), /two free projects/);
  await assert.rejects(sb.requestDatabase(actor(acctA, USER_A), projectA), (e: unknown) => e instanceof MagicError && e.code === "limit_reached");
  s.projects[1].status = "INACTIVE"; // paused projects don't count
  assert.equal((await sb.planDatabase(actor(acctA, USER_A), projectA)).blocked, null);
  s.projects = [];
  s.plan = "pro";
  const paid = await sb.planDatabase(actor(acctA, USER_A), projectA);
  assert.equal(paid.free, false);
  assert.match(paid.costNotes.join(" "), /Pro plan/);
  s.plan = "free";
});

let approvalId = "";
let fingerprint = "";
test("request creates an approval only: nothing at Supabase; re-asking reuses it; other tenants can't see it", async () => {
  const before = s.calls.filter((c) => c.startsWith("POST /v1/projects")).length;
  const r = await sb.requestDatabase(actor(acctA, USER_A, "claude"), projectA);
  approvalId = r.approval.id;
  fingerprint = String(r.approval.plan.fingerprint);
  assert.equal(r.approval.requested_via, "claude");
  assert.equal(r.approval.status, "pending");
  assert.equal(s.calls.filter((c) => c.startsWith("POST /v1/projects")).length, before, "no project created");
  assert.equal(sql(`select count(*) from public.magic_provider_resources where project_id = '${projectA}' and provider = 'supabase'`), "0");
  const again = await sb.requestDatabase(actor(acctA, USER_A), projectA);
  assert.equal(again.reused, true);
  assert.equal(again.approval.id, approvalId);
  await assert.rejects(ap.getApproval(actor(acctB, USER_B), approvalId), (e: unknown) => e instanceof MagicError && e.code === "not_found");
});

test("only a signed-in person with edit rights can approve; a changed plan is refused", async () => {
  await assert.rejects(run.approveAndRun(actor(acctA, USER_A, "claude"), approvalId, fingerprint), (e: unknown) => e instanceof MagicError && /Claude can ask/.test(e.message));
  await assert.rejects(run.approveAndRun(actor(acctA, USER_A, "user", false), approvalId, fingerprint), (e: unknown) => e instanceof MagicError && e.code === "forbidden");
  await assert.rejects(run.approveAndRun(actor(acctB, USER_B), approvalId, fingerprint), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  await assert.rejects(run.approveAndRun(actor(acctA, USER_A), approvalId, "0".repeat(64)), (e: unknown) => e instanceof MagicError && /changed since you opened it/.test(e.message));
  assert.equal(sql(`select status from public.magic_approvals where id = '${approvalId}'`), "pending");
});

test("quota at Supabase: nothing left behind, clear message, approval records the error", async () => {
  s.quotaOnCreate = true;
  await assert.rejects(run.approveAndRun(actor(acctA, USER_A), approvalId, fingerprint), (e: unknown) => e instanceof MagicError && e.code === "limit_reached" && /two free projects/.test(e.message));
  s.quotaOnCreate = false;
  assert.equal(sql(`select count(*) from public.magic_provider_resources where project_id = '${projectA}' and provider = 'supabase'`), "0");
  assert.equal(sql(`select status || ':' || (error is not null)::text from public.magic_approvals where id = '${approvalId}'`), "consumed:true");
  // Consumed: can't be approved twice.
  await assert.rejects(run.approveAndRun(actor(acctA, USER_A), approvalId, fingerprint), /already decided/);
});

test("approved create: project created once with an encrypted password; provisioning then finishing steps", async () => {
  const r = await sb.requestDatabase(actor(acctA, USER_A), projectA);
  const out = await run.approveAndRun(actor(acctA, USER_A), r.approval.id, String(r.approval.plan.fingerprint));
  assert.equal(out.result.ref, REF);
  assert.equal(s.projects.length, 1);
  const pw = sql(`select ciphertext from public.magic_credentials where project_id = '${projectA}' and kind = 'db_password'`);
  assert.ok(pw && !pw.includes(s.projects[0].db_pass), "password stored encrypted");
  let db = await sb.getProjectDatabase(actor(acctA, USER_A), projectA, { live: true });
  assert.equal(db!.status, "provisioning");
  assert.equal(s.migrations.length, 0, "nothing applied before Supabase is ready");

  s.projects[0].status = "ACTIVE_HEALTHY";
  db = await sb.getProjectDatabase(actor(acctA, USER_A), projectA, { live: true });
  assert.equal(db!.status, "ready", JSON.stringify(db));
  assert.deepEqual(Object.fromEntries(Object.entries(db!.steps).map(([k, v]) => [k, v?.status])), { keys: "done", vercel_env: "done", auth_urls: "done", starter_tables: "done", redeploy: "done" });
  // Least privilege: only URL + publishable key reach Vercel; never secret/service keys.
  assert.deepEqual(s.env.map((e) => e.key).sort(), ["NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "NEXT_PUBLIC_SUPABASE_URL"]);
  assert.ok(!JSON.stringify(s.env).includes("NEVERCOPY"));
  assert.ok(!sql(`select metadata::text from public.magic_provider_resources where project_id = '${projectA}' and provider = 'supabase'`).includes("NEVERCOPY"));
  assert.deepEqual(s.authPatches[0], { site_url: "https://kate-bookings.vercel.app", uri_allow_list: "https://kate-bookings.vercel.app/**" });
  assert.deepEqual(s.migrations.map((m) => m.name), ["magic_profiles"]);
  assert.equal(s.deployments, 1);
  assert.equal(sql(`select count(*) from public.magic_environment_variables where project_id = '${projectA}' and source_provider = 'supabase'`), "6");
  // Idempotent: further checks don't redo anything.
  const calls = s.calls.length;
  await sb.advanceDatabase(actor(acctA, USER_A), projectA);
  assert.equal(s.migrations.length, 1);
  assert.equal(s.deployments, 1);
  assert.ok(!s.calls.slice(calls).some((c) => c.startsWith("POST") || c.startsWith("PATCH")));
});

test("crash between recording and creating: next check adopts or creates exactly once", async () => {
  // Simulate a crash after Supabase created the project but before Magic saved the ref.
  sql(`update public.magic_provider_resources set status = 'creating', external_id = 'pending:kate-bookings', metadata = metadata - 'steps' - 'applied' where project_id = '${projectA}' and provider = 'supabase'`);
  const n = s.projects.length;
  const db = await sb.advanceDatabase(actor(acctA, USER_A), projectA);
  assert.equal(s.projects.length, n, "adopted, not duplicated");
  assert.equal(db!.ref, REF);
  assert.equal(db!.status, "ready");
});

test("schema + security check record and resolve findings", async () => {
  s.readOnlyRows = [
    { name: "profiles", rls_enabled: true, columns: [{ name: "id", type: "uuid", nullable: false }], policies: [{ name: "profiles: read own", command: "SELECT", roles: ["authenticated"], using: "(auth.uid() = id)", check: null }] },
    { name: "bookings", rls_enabled: false, columns: [], policies: [] },
  ];
  const r = await sb.checkDatabaseSecurity(actor(acctA, USER_A), projectA);
  assert.equal(r.tables, 2);
  assert.equal(sql(`select count(*) from public.magic_security_findings where project_id = '${projectA}' and status = 'open' and code = 'db.rls_disabled:bookings'`), "1");
  s.readOnlyRows[1] = { name: "bookings", rls_enabled: true, columns: [], policies: [{ name: "own", command: "ALL", roles: ["authenticated"], using: "(auth.uid() = user_id)", check: null }] };
  await sb.checkDatabaseSecurity(actor(acctA, USER_A), projectA);
  assert.equal(sql(`select status from public.magic_security_findings where project_id = '${projectA}' and code = 'db.rls_disabled:bookings'`), "resolved");
});

test("migration: reviewed, approved, applied exactly as shown; Claude can't approve; wrong database refused", async () => {
  const sqlText = "create table public.bookings2 (id uuid primary key);";
  const r = await sb.requestMigration(actor(acctA, USER_A, "claude"), projectA, { name: "Add bookings 2", sql: sqlText });
  assert.equal(r.approval.risk, "high", "table without RLS is flagged");
  assert.deepEqual(r.review.createsTablesWithoutRls, ["bookings2"]);
  const fp = String(r.approval.plan.fingerprint);
  await assert.rejects(run.approveAndRun(actor(acctA, USER_A, "claude"), r.approval.id, fp));
  await run.approveAndRun(actor(acctA, USER_A), r.approval.id, fp);
  assert.deepEqual(s.migrations.at(-1), { name: "add_bookings_2", query: sqlText });

  const r2 = await sb.requestMigration(actor(acctA, USER_A), projectA, { name: "x", sql: "select 1;" });
  sql(`update public.magic_approvals set plan = jsonb_set(plan, '{ref}', '"zzzzzzzzzzzzzzzzzzzz"') where id = '${r2.approval.id}'`);
  const fresh = await ap.getApproval(actor(acctA, USER_A), r2.approval.id);
  await assert.rejects(run.approveAndRun(actor(acctA, USER_A), r2.approval.id, String(fresh.plan.fingerprint)), /database changed/);
  const r3 = await sb.requestMigration(actor(acctA, USER_A), projectA, { name: "y", sql: "select 2;" });
  assert.equal(await ap.rejectApproval(actor(acctA, USER_A), r3.approval.id), true);
  await assert.rejects(run.approveAndRun(actor(acctA, USER_A), r3.approval.id, String(r3.approval.plan.fingerprint)), /already decided/);
  // Expired requests can't be approved.
  const r4 = await sb.requestMigration(actor(acctA, USER_A), projectA, { name: "z", sql: "select 3;" });
  sql(`update public.magic_approvals set expires_at = now() - interval '1 second' where id = '${r4.approval.id}'`);
  await assert.rejects(run.approveAndRun(actor(acctA, USER_A), r4.approval.id, String(r4.approval.plan.fingerprint)), /expired/);
});

test("another tenant can't read or change this website's database", async () => {
  await assert.rejects(sb.getProjectDatabase(actor(acctB, USER_B), projectA), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  await assert.rejects(sb.requestMigration(actor(acctB, USER_B), projectA, { name: "x", sql: "select 1;" }), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  await assert.rejects(sb.getDatabaseSchema(actor(acctB, USER_B), projectA), (e: unknown) => e instanceof MagicError && e.code === "not_found");
});

test("disconnect revokes at Supabase, removes sign-in tokens, keeps the database password", async () => {
  const ok = await sb.disconnectSupabase(acctA, USER_A, connA);
  assert.equal(ok, true);
  assert.equal(s.revoked, 1);
  assert.equal(sql(`select count(*) from public.magic_credentials where connection_id = '${connA}' and project_id is null`), "0");
  assert.equal(sql(`select count(*) from public.magic_credentials where connection_id = '${connA}' and kind = 'db_password'`), "1");
  await assert.rejects(sb.supabaseAccessToken(acctA), (e: unknown) => e instanceof MagicError && /isn't connected/.test(e.message));
});
