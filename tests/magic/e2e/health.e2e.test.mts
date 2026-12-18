// Stage 8a service e2e: lib/magic/server/health.ts (+ rollback/promote and
// database restore through approvals, runtime logs, scheduled checks) against
// the throwaway Postgres (fake-postgrest) and in-process fakes of Vercel, the
// Supabase Management API and the live website.
import { test } from "node:test";
// Built at runtime so no literal in the repo looks like a credential.
const FAKE_LIVE_KEY = ["sk", "live", "abcdefghijklmnopqrstuvwx"].join("_");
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

const T0 = Date.UTC(2026, 11, 12, 9, 0);
type VDep = { uid: string; readyState: string; target: string; created: number; meta: Record<string, string>; projectId: string; url: string };
const S = {
  deps: new Map<string, VDep[]>([
    [
      "prj_1",
      [
        { uid: "dpl_c", readyState: "READY", target: "production", created: T0 + 3 * 60_000, meta: { githubCommitMessage: "Add booking form" }, projectId: "prj_1", url: "kate-c.vercel.app" },
        { uid: "dpl_b", readyState: "READY", target: "production", created: T0 + 2 * 60_000, meta: { githubCommitMessage: "New hero" }, projectId: "prj_1", url: "kate-b.vercel.app" },
        { uid: "dpl_a", readyState: "READY", target: "production", created: T0 + 1 * 60_000, meta: { githubCommitMessage: "First version" }, projectId: "prj_1", url: "kate-a.vercel.app" },
      ],
    ],
    ["prj_2", [{ uid: "dpl_z", readyState: "ERROR", target: "production", created: T0, meta: { githubCommitMessage: "Broken" }, projectId: "prj_2", url: "z.vercel.app" }]],
  ]),
  last: new Map<string, Record<string, unknown> | null>(),
  rollbacks: [] as string[],
  promotes: [] as string[],
  deploys: [] as unknown[],
  site: new Map<string, number>([["kate-site.vercel.app", 500], ["busy-site.vercel.app", 200]]),
  sbStatus: new Map<string, string>([["abcdefghijklmnopqrst", "INACTIVE"], ["bcdefghijklmnopqrstu", "ACTIVE_HEALTHY"]]),
  restores: [] as string[],
  restoreStatus: 200,
  calls: [] as string[],
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const method = (init?.method ?? "GET").toUpperCase();
  if (url.hostname.endsWith(".vercel.app")) {
    S.calls.push(`SITE ${url.hostname}`);
    return new Response("site", { status: S.site.get(url.hostname) ?? 404 });
  }
  if (url.hostname === "api.vercel.com") {
    S.calls.push(`${method} ${url.pathname}${url.search}`);
    const path = url.pathname;
    if (path === "/v2/oauth/access_token") return json(200, { access_token: `vca_${"x".repeat(24)}`, token_type: "Bearer", expires_in: 3600, team_id: "team_1" });
    if (path === "/v6/deployments" && method === "GET") {
      const pid = url.searchParams.get("projectId")!;
      const list = (S.deps.get(pid) ?? []).filter((d) => !url.searchParams.get("target") || d.target === url.searchParams.get("target"));
      return json(200, { deployments: list });
    }
    let m = /^\/v9\/projects\/(prj_\d)$/.exec(path);
    if (m) return json(200, { id: m[1], name: m[1], targets: { production: { alias: [m[1] === "prj_1" ? "kate-site.vercel.app" : "busy-site.vercel.app"] } }, lastAliasRequest: url.searchParams.get("rollbackInfo") === "true" ? (S.last.get(m[1]) ?? null) : null });
    m = /^\/v1\/projects\/(prj_\d)\/rollback\/(dpl_\w+)$/.exec(path);
    if (m && method === "POST") {
      assert.equal(url.searchParams.get("description"), "Rolled back with Magic Setup");
      S.rollbacks.push(m[2]);
      S.last.set(m[1], { type: "rollback", jobStatus: "succeeded", toDeploymentId: m[2], fromDeploymentId: "dpl_c", requestedAt: Date.now() });
      return new Response(null, { status: 201 });
    }
    m = /^\/v10\/projects\/(prj_\d)\/promote\/(dpl_\w+)$/.exec(path);
    if (m && method === "POST") {
      S.promotes.push(m[2]);
      S.last.set(m[1], { type: "promote", jobStatus: "succeeded", toDeploymentId: m[2], requestedAt: Date.now() });
      return new Response(null, { status: 201 });
    }
    m = /^\/v1\/projects\/(prj_\d)\/deployments\/(dpl_\w+)\/runtime-logs$/.exec(path);
    if (m) {
      const lines = [
        { level: "error", message: "Error: relation \"bookings\" does not exist", requestPath: "/api/book", responseStatusCode: 500, source: "serverless", timestampInMs: T0 + 1, rowId: "1", domain: "x", messageTruncated: false, requestMethod: "POST" },
        { level: "error", message: "Error: relation \"bookings\" does not exist", requestPath: "/api/book", responseStatusCode: 500, source: "serverless", timestampInMs: T0 + 2, rowId: "2", domain: "x", messageTruncated: false, requestMethod: "POST" },
        { level: "info", message: `GET / 200 ${FAKE_LIVE_KEY}`, requestPath: "/", responseStatusCode: 200, source: "request", timestampInMs: T0 + 3, rowId: "3", domain: "x", messageTruncated: false, requestMethod: "GET" },
      ];
      return new Response(lines.map((l) => JSON.stringify(l)).join("\n") + "\n", { status: 200, headers: { "content-type": "application/stream+json" } });
    }
    m = /^\/v13\/deployments\/(dpl_\w+)$/.exec(path);
    if (m) return json(200, { uid: m[1], readyState: m[1] === "dpl_z" ? "ERROR" : "READY", target: "production" });
    m = /^\/v3\/deployments\/(dpl_\w+)\/events$/.exec(path);
    if (m) return json(200, [{ type: "stdout", payload: { text: "Running build" } }, { type: "stderr", payload: { text: "Module not found: Can't resolve '@/lib/booking'" } }, { type: "stderr", payload: { text: 'Error: Command "npm run build" exited with 1' } }]);
    if (path === "/v13/deployments" && method === "POST") {
      S.deploys.push(JSON.parse(String(init!.body)));
      return json(200, { uid: "dpl_new", readyState: "QUEUED", target: "production", created: Date.now(), meta: {} });
    }
    return json(404, { error: { code: "not_found", message: `fake vercel ${method} ${path}` } });
  }
  if (url.hostname === "api.supabase.com") {
    S.calls.push(`${method} ${url.pathname}`);
    let m = /^\/v1\/projects\/([a-z]{20})$/.exec(url.pathname);
    if (m) return json(200, { ref: m[1], status: S.sbStatus.get(m[1]) });
    m = /^\/v1\/projects\/([a-z]{20})\/health$/.exec(url.pathname);
    if (m) {
      assert.equal(url.searchParams.get("services"), "db,auth,rest,storage");
      return json(200, [{ name: "db", healthy: true, status: "ACTIVE_HEALTHY" }, { name: "auth", healthy: true, status: "ACTIVE_HEALTHY" }, { name: "rest", healthy: true, status: "ACTIVE_HEALTHY" }, { name: "storage", healthy: false, status: "COMING_UP" }]);
    }
    m = /^\/v1\/projects\/([a-z]{20})\/database\/query\/read-only$/.exec(url.pathname);
    if (m) return json(201, [{ bytes: 9_437_184 }]);
    m = /^\/v1\/projects\/([a-z]{20})\/restore$/.exec(url.pathname);
    if (m && method === "POST") {
      if (S.restoreStatus !== 200) return json(S.restoreStatus, { message: "Payment required" });
      S.restores.push(m[1]);
      S.sbStatus.set(m[1], "RESTORING");
      return json(200, {});
    }
    return json(404, { message: "fake supabase" });
  }
  return realFetch(input, init);
}) as typeof fetch;

const health = await import("@/lib/magic/server/health");
const vercel = await import("@/lib/magic/server/vercel");
const supa = await import("@/lib/magic/server/supabase");
const creds = await import("@/lib/magic/server/credentials");
const { approveAndRun } = await import("@/lib/magic/server/approval-run");
const { getApproval } = await import("@/lib/magic/server/approvals");
const { createAdminClient } = await import("@/lib/supabase/admin");
const { MagicError } = await import("@/lib/magic/server/projects");
const { inferSetupPlan } = await import("@/lib/magic/requirements");

const USER_A = "00000000-0000-0000-0000-00000000f8a1";
const USER_B = "00000000-0000-0000-0000-00000000f8b1";
let acctA = "", acctB = "", p1 = "", p2 = "", vconn = "";
const actor = (accountId: string, userId: string, via: "user" | "claude" | "system" = "user", canWrite = true) => ({ accountId, userId, supabase: createAdminClient(), plan: {} as never, canWrite, via });
const plan = inferSetupPlan({ siteType: "booking", needsAccounts: "yes", needsEmail: "no", needsPayments: "no", hasDomain: "no" });

function seedProject(name: string, slug: string, live: string, vercelProject: string, ref: string, sconn: string): string {
  const pj = JSON.stringify(plan).replace(/'/g, "''");
  const id = sql(`insert into public.magic_projects (account_id, name, slug, status, setup_plan, live_url) values ('${acctA}', '${name}', '${slug}', 'active', '${pj}'::jsonb, 'https://${live}') returning id`);
  sql(`insert into public.magic_provider_resources (account_id, project_id, connection_id, provider, resource_type, external_id, external_name, status, metadata) values ('${acctA}', '${id}', '${vconn}', 'vercel', 'project', '${vercelProject}', '${slug}', 'active', '{}')`);
  sql(`insert into public.magic_provider_resources (account_id, project_id, provider, resource_type, external_id, external_name, status, metadata) values ('${acctA}', '${id}', 'github', 'repository', '${vercelProject === "prj_1" ? 101 : 102}', 'kate/${slug}', 'active', '{"default_branch":"main"}')`);
  sql(`insert into public.magic_provider_resources (account_id, project_id, connection_id, provider, resource_type, external_id, external_name, status, metadata) values ('${acctA}', '${id}', '${sconn}', 'supabase', 'supabase_project', '${ref}', '${slug}-db', 'active', '{"steps":{"keys":{"status":"done","at":"2026-12-12T00:00:00Z"},"starter_tables":{"status":"done","at":"2026-12-12T00:00:00Z"}}}')`);
  return id;
}

test("seed: two live websites on Vercel with databases", async () => {
  sql(`insert into auth.users (id, email) values ('${USER_A}', 'a@h8.test'), ('${USER_B}', 'b@h8.test') on conflict do nothing`);
  acctA = sql(`select public.magic_ensure_account('${USER_A}', 'H8 A')`);
  acctB = sql(`select public.magic_ensure_account('${USER_B}', 'H8 B')`);
  vconn = sql(`insert into public.magic_provider_connections (account_id, provider, status, external_account_id, external_account_name, metadata, connected_at) values ('${acctA}', 'vercel', 'connected', 'icfg_h8', 'Kate', '{"team_id":"team_1","kind":"team"}', now()) returning id`);
  const sconn = sql(`insert into public.magic_provider_connections (account_id, provider, status, external_account_id, external_account_name, metadata, connected_at) values ('${acctA}', 'supabase', 'connected', 'kate-org', 'Kate org', '{}', now()) returning id`);
  await creds.putCredential(acctA, sconn, "access_token", ["sbp", "oauth", "token", "x".repeat(16)].join("_"), new Date(Date.now() + 3600_000));
  p1 = seedProject("Kate Site", "kate-site", "kate-site.vercel.app", "prj_1", "abcdefghijklmnopqrst", sconn);
  p2 = seedProject("Busy Site", "busy-site", "busy-site.vercel.app", "prj_2", "bcdefghijklmnopqrstu", sconn);
});

test("health check: reads only, finds the 500 and the paused database, records one run", async () => {
  const before = S.calls.length;
  const r = await health.runHealthCheck(actor(acctA, USER_A), p1);
  const writes = S.calls.slice(before).filter((c) => /^(POST|PATCH|PUT|DELETE) /.test(c) && !c.includes("/oauth/access_token") && !c.includes("/query/read-only"));
  assert.deepEqual(writes, [], "a health check never changes anything at the providers");
  const by = new Map(r.checks.map((c) => [c.key, c]));
  assert.equal(by.get("website")!.status, "fail");
  assert.deepEqual(by.get("website")!.repairs, ["rollback"]);
  assert.equal(by.get("website")!.facts?.rollback_target, "dpl_b");
  assert.equal(by.get("hosting")!.status, "ok");
  assert.equal(by.get("database")!.status, "fail");
  assert.deepEqual(by.get("database")!.repairs, ["restore_database"]);
  assert.equal(r.overall, "fail");
  assert.ok(r.runId);
  assert.equal(sql(`select count(*) from public.magic_health_checks where run_id = '${r.runId}'`), String(r.checks.length));
  assert.equal(sql(`select health_status from public.magic_projects where id = '${p1}'`), "fail");
  const latest = await health.latestHealth(actor(acctA, USER_A), p1);
  assert.equal(latest!.runId, r.runId);
  assert.deepEqual(latest!.checks.map((c) => c.key), r.checks.map((c) => c.key));
});

test("tenant isolation: another account can't read, check or repair this website", async () => {
  const b = actor(acctB, USER_B);
  await assert.rejects(health.latestHealth(b, p1), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  await assert.rejects(health.runHealthCheck(b, p1), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  await assert.rejects(health.executeRepairs(b, p1, ["redeploy"], { origin: "https://magic.example" }), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  await assert.rejects(vercel.readRuntimeLogs(b, p1, "dpl_c"), (e: unknown) => e instanceof MagicError && e.code === "not_found");
});

test("repairs: approval repairs only ask; unneeded ones are skipped; read-only can't repair", async () => {
  await assert.rejects(health.executeRepairs(actor(acctA, USER_A, "claude", false), p1, ["rollback"], { origin: "https://magic.example" }), (e: unknown) => e instanceof MagicError && e.code === "forbidden");
  const { results } = await health.executeRepairs(actor(acctA, USER_A, "claude"), p1, ["rollback", "redeploy", "restore_database"], { origin: "https://magic.example" });
  const by = new Map(results.map((r) => [r.kind, r]));
  assert.equal(by.get("rollback")!.outcome, "approval_needed");
  assert.match(by.get("rollback")!.approvalUrl!, /^https:\/\/magic\.example\/magic\/approvals\/[0-9a-f-]{36}$/);
  assert.equal(by.get("redeploy")!.outcome, "not_needed", "the latest deployment is fine, so redeploying isn't offered");
  assert.equal(by.get("restore_database")!.outcome, "approval_needed");
  assert.deepEqual(S.rollbacks, [], "nothing rolled back without approval");
  assert.deepEqual(S.restores, [], "nothing restored without approval");
  assert.deepEqual(S.deploys, []);
  assert.equal(sql(`select count(*) from public.magic_approvals where project_id = '${p1}' and status = 'pending'`), "2");
});

test("rollback: Claude can't approve; a person approves; exactly the approved deployment goes live", async () => {
  const id = sql(`select id from public.magic_approvals where project_id = '${p1}' and action = 'vercel.set_production' and status = 'pending'`);
  const a = await getApproval(actor(acctA, USER_A), id);
  assert.equal(a.plan.mode, "rollback");
  assert.equal(a.plan.deployment_id, "dpl_b");
  assert.ok((a.plan.warnings as string[]).some((w) => /automatic publishing/.test(w)));
  await assert.rejects(approveAndRun(actor(acctA, USER_A, "claude"), id, String(a.plan.fingerprint)), /Only a person/);
  await assert.rejects(approveAndRun(actor(acctA, USER_A), id, "0".repeat(64)), /changed since you opened it/);
  const { result } = await approveAndRun(actor(acctA, USER_A), id, String(a.plan.fingerprint));
  assert.deepEqual(result, { mode: "rollback", deployment: "dpl_b", job_status: "succeeded" });
  assert.deepEqual(S.rollbacks, ["dpl_b"]);
  await assert.rejects(approveAndRun(actor(acctA, USER_A), id, String(a.plan.fingerprint)), /already decided/);
  assert.equal(sql(`select count(*) from public.magic_operation_logs where project_id = '${p1}' and action = 'vercel.rollback'`), "1");
  const prod = await vercel.getProductionState(actor(acctA, USER_A), p1);
  assert.equal(prod!.currentId, "dpl_b");
  assert.equal(prod!.rolledBack, true);
  // Health now warns that new code won't go live, and offers to undo.
  S.site.set("kate-site.vercel.app", 200);
  const r = await health.runHealthCheck(actor(acctA, USER_A), p1);
  const hosting = r.checks.find((c) => c.key === "hosting")!;
  assert.equal(hosting.status, "warn");
  assert.deepEqual(hosting.repairs, ["undo_rollback"]);
});

test("undo rollback: promote puts the newest working version back, after approval", async () => {
  await assert.rejects(vercel.requestProductionChange(actor(acctA, USER_A), p2, { mode: "promote" }), /isn't rolled back/);
  const { approval, plan: pl } = await vercel.requestProductionChange(actor(acctA, USER_A), p1, { mode: "promote" });
  assert.equal(pl.deployment_id, "dpl_c");
  assert.deepEqual(S.promotes, []);
  await approveAndRun(actor(acctA, USER_A), approval.id, String(approval.plan.fingerprint));
  assert.deepEqual(S.promotes, ["dpl_c"]);
  assert.equal((await vercel.getProductionState(actor(acctA, USER_A), p1))!.rolledBack, false);
});

test("rollback guardrails: only earlier working versions; stale approvals never run", async () => {
  await assert.rejects(vercel.requestProductionChange(actor(acctA, USER_A), p1, { mode: "rollback", deploymentId: "dpl_c" }), /earlier, working version/);
  await assert.rejects(vercel.requestProductionChange(actor(acctA, USER_A), p1, { mode: "rollback", deploymentId: "dpl_z" }), /earlier, working version/);
  await assert.rejects(vercel.requestProductionChange(actor(acctA, USER_A), p2, { mode: "rollback" }), /no earlier working version/);
  const { approval } = await vercel.requestProductionChange(actor(acctA, USER_A), p1, { mode: "rollback", deploymentId: "dpl_a" });
  // The website moves to another Vercel project before anyone approves.
  sql(`update public.magic_provider_resources set external_id = 'prj_9' where project_id = '${p1}' and provider = 'vercel'`);
  const n = S.rollbacks.length;
  await assert.rejects(approveAndRun(actor(acctA, USER_A), approval.id, String(approval.plan.fingerprint)), /changed since this was requested/);
  assert.equal(S.rollbacks.length, n, "no call to Vercel for a stale plan");
  assert.match(sql(`select error from public.magic_approvals where id = '${approval.id}'`), /changed since/);
  sql(`update public.magic_provider_resources set external_id = 'prj_1' where project_id = '${p1}' and provider = 'vercel'`);
});

test("restore database: approved restore calls Supabase once; plan limits are explained", async () => {
  const id = sql(`select id from public.magic_approvals where project_id = '${p1}' and action = 'supabase.restore_project' and status = 'pending'`);
  const a = await getApproval(actor(acctA, USER_A), id);
  assert.ok((a.plan.cost_notes as string[]).some((n) => /two active free projects/.test(n)));
  S.restoreStatus = 402;
  await assert.rejects(approveAndRun(actor(acctA, USER_A), id, String(a.plan.fingerprint)), (e: unknown) => e instanceof MagicError && e.code === "limit_reached");
  S.restoreStatus = 200;
  const again = await supa.requestDatabaseRestore(actor(acctA, USER_A), p1);
  assert.equal(again.reused, false, "the consumed request can't be reused");
  await approveAndRun(actor(acctA, USER_A), again.approval.id, String(again.approval.plan.fingerprint));
  assert.deepEqual(S.restores, ["abcdefghijklmnopqrst"]);
  const h = await supa.getDatabaseHealth(actor(acctA, USER_A), p1);
  assert.equal(h!.state, "provisioning");
  await assert.rejects(supa.requestDatabaseRestore(actor(acctA, USER_A), p1), /isn't paused/);
});

test("database health: services and size from Supabase", async () => {
  const h = await supa.getDatabaseHealth(actor(acctA, USER_A), p2);
  assert.equal(h!.state, "ready");
  assert.equal(h!.sizeBytes, 9_437_184);
  assert.deepEqual(h!.services.map((s) => `${s.name}:${s.status}`), ["db:ACTIVE_HEALTHY", "auth:ACTIVE_HEALTHY", "rest:ACTIVE_HEALTHY", "storage:COMING_UP"]);
});

test("runtime errors: grouped, redacted, only this website's deployments", async () => {
  const v = await health.getRuntimeErrors(actor(acctA, USER_A), p1);
  assert.equal(v.deploymentId, "dpl_c");
  assert.equal(v.linesRead, 3);
  assert.equal(v.errors.length, 1);
  assert.equal(v.errors[0].count, 2);
  assert.deepEqual(v.errors[0].paths, ["/api/book"]);
  const raw = await vercel.readRuntimeLogs(actor(acctA, USER_A), p1, "dpl_c");
  assert.ok(!raw.includes(FAKE_LIVE_KEY), "secrets in log lines are redacted");
  await assert.rejects(vercel.readRuntimeLogs(actor(acctA, USER_A), p1, "dpl_z"), /doesn't belong to this website/);
  await assert.rejects(vercel.readRuntimeLogs(actor(acctA, USER_A), p1, "../../v2/user"), /isn't a Vercel deployment id/);
});

test("diagnose: failed build gives clues; redeploy is offered and runs when asked", async () => {
  const d = await health.diagnose(actor(acctA, USER_A), p2, "my changes don't show after I push");
  assert.ok(d.areas.includes("hosting"));
  assert.equal(d.buildDeploymentId, "dpl_z");
  assert.deepEqual(d.buildClues.map((c) => c.code), ["command_failed", "module_not_found"]);
  assert.ok(d.repairs.some((r) => r.kind === "redeploy"));
  const { results } = await health.executeRepairs(actor(acctA, USER_A), p2, ["redeploy"], { origin: "https://magic.example" });
  assert.equal(results[0].outcome, "done");
  assert.equal(S.deploys.length, 1);
  assert.equal(sql(`select count(*) from public.magic_operation_logs where project_id = '${p2}' and action = 'maintenance.repair'`), "1");
});

test("scheduled checks: read-only, once a day per website, owner's account only", async () => {
  sql(`update public.magic_projects set health_checked_at = null where id = '${p2}'`);
  sql(`update public.magic_projects set health_checked_at = now() where id = '${p1}'`);
  const n = S.deploys.length;
  const r1 = await health.runScheduledHealthChecks({ budgetMs: 30_000 });
  assert.ok(r1.checked >= 1);
  assert.notEqual(sql(`select health_checked_at is null from public.magic_projects where id = '${p2}'`), "t");
  const r2 = await health.runScheduledHealthChecks({ budgetMs: 30_000 });
  assert.equal(sql(`select count(*) from public.magic_projects where status in ('active','attention') and (health_checked_at is null or health_checked_at < now() - interval '1 day')`), "0");
  assert.equal(r2.checked, 0, "checked within 24 hours: skipped");
  assert.equal(S.deploys.length, n, "scheduled checks never repair anything");
});

test("retention: health rows older than 30 days are pruned on the next check", async () => {
  sql(`insert into public.magic_health_checks (account_id, project_id, run_id, area, check_key, status, summary, checked_at) values ('${acctA}', '${p1}', gen_random_uuid(), 'website', 'website', 'ok', 'old', now() - interval '40 days')`);
  await health.runHealthCheck(actor(acctA, USER_A), p1);
  assert.equal(sql(`select count(*) from public.magic_health_checks where project_id = '${p1}' and checked_at < now() - interval '30 days'`), "0");
});
