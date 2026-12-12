import { test } from "node:test";
import assert from "node:assert/strict";
import {
  REPAIRS,
  areasForProblem,
  describeHealth,
  diagnoseBuildLog,
  errorSignature,
  focusChecks,
  groupRuntimeErrors,
  overallStatus,
  parseRuntimeLogs,
  planRepairs,
  productionState,
  type HealthCheck,
  type ProdDeployment,
} from "@/lib/magic/maintenance";
import { parseDbSize, parseServiceHealth } from "@/lib/magic/server/supabase";
import { reportFromRows } from "@/lib/magic/server/health";
import { liveTools } from "@/lib/magic/mcp/tools";
import { MAGIC_MCP_LIVE_STAGE, MAGIC_TOOLS, stageLabel } from "@/lib/magic/mcp/catalog";

const check = (over: Partial<HealthCheck>): HealthCheck => ({ key: "k", area: "website", status: "ok", title: "T", detail: "D", ...over });

test("overall status: worst wins, unknown never hides problems, all-unknown stays unknown", () => {
  assert.equal(overallStatus([]), "unknown");
  assert.equal(overallStatus([check({}), check({ status: "ok" })]), "ok");
  assert.equal(overallStatus([check({}), check({ status: "warn" })]), "warn");
  assert.equal(overallStatus([check({ status: "warn" }), check({ status: "fail" }), check({ status: "unknown" })]), "fail");
  assert.equal(overallStatus([check({ status: "unknown" }), check({ status: "unknown" })]), "unknown");
  // A partial check (some parts couldn't be read) is not "healthy".
  assert.equal(overallStatus([check({ status: "ok" }), check({ status: "unknown" })]), "warn");
});

test("every repair has a mode; only rollback/undo/restore need approval; reconnect is manual", () => {
  const approval = Object.entries(REPAIRS).filter(([, r]) => r.mode === "approval").map(([k]) => k).sort();
  assert.deepEqual(approval, ["restore_database", "rollback", "undo_rollback"]);
  assert.equal(REPAIRS.reconnect.mode, "manual");
  for (const r of Object.values(REPAIRS)) assert.ok(r.explain.length > 30 && r.title.length > 5);
});

test("planRepairs merges by kind, keeps severity order, skips ok checks, carries facts", () => {
  const plan = planRepairs([
    check({ key: "a", status: "ok", repairs: ["redeploy"] }),
    check({ key: "b", title: "Domain x", area: "domains", status: "warn", repairs: ["recheck_domains"] }),
    check({ key: "c", title: "Live website", status: "fail", repairs: ["rollback"], facts: { rollback_target: "dpl_old" } }),
    check({ key: "d", title: "Domain y", area: "domains", status: "warn", repairs: ["recheck_domains"] }),
  ]);
  assert.deepEqual(plan.map((p) => p.kind), ["rollback", "recheck_domains"]);
  assert.equal(plan[0].mode, "approval");
  assert.equal(plan[0].facts.rollback_target, "dpl_old");
  assert.deepEqual(plan[1].because, ["Domain x", "Domain y"]);
  assert.equal(planRepairs([check({ status: "ok", repairs: ["redeploy"] })]).length, 0);
});

const dep = (id: string, minutesAgo: number, state = "ready", target: string | null = "production"): ProdDeployment => ({
  id,
  state,
  target,
  createdAt: new Date(Date.UTC(2026, 11, 12, 12, 0) - minutesAgo * 60_000).toISOString(),
  commitMessage: id,
});

test("production state: newest ready is live; earlier ready ones are rollback targets", () => {
  const s = productionState([dep("dpl_c", 1, "error"), dep("dpl_b", 10), dep("dpl_a", 20), dep("dpl_p", 5, "ready", "preview")], null);
  assert.equal(s.currentId, "dpl_b");
  assert.equal(s.rolledBack, false);
  assert.deepEqual(s.rollbackTargets.map((t) => t.id), ["dpl_a"]);
  assert.equal(s.newestReadyId, "dpl_b");
});

test("production state: a succeeded rollback pins live to its target and flags rolled back", () => {
  const ds = [dep("dpl_c", 1), dep("dpl_b", 10), dep("dpl_a", 20)];
  const s = productionState(ds, { type: "rollback", jobStatus: "succeeded", toDeploymentId: "dpl_b", fromDeploymentId: "dpl_c" });
  assert.equal(s.currentId, "dpl_b");
  assert.equal(s.rolledBack, true);
  assert.equal(s.newestReadyId, "dpl_c");
  assert.deepEqual(s.rollbackTargets.map((t) => t.id), ["dpl_a"]);
  // A later promote clears the rolled-back state.
  const p = productionState(ds, { type: "promote", jobStatus: "succeeded", toDeploymentId: "dpl_c" });
  assert.equal(p.rolledBack, false);
  assert.equal(p.currentId, "dpl_c");
  // A job still running is "changing" and doesn't move the pointer yet.
  const c = productionState(ds, { type: "rollback", jobStatus: "in-progress", toDeploymentId: "dpl_a" });
  assert.equal(c.changing, true);
  assert.equal(c.currentId, "dpl_c");
  // A failed job changes nothing.
  assert.equal(productionState(ds, { type: "rollback", jobStatus: "failed", toDeploymentId: "dpl_a" }).currentId, "dpl_c");
});

test("production state: nothing ready means nothing live and nothing to roll back to", () => {
  const s = productionState([dep("dpl_x", 1, "error"), dep("dpl_y", 2, "building")], null);
  assert.equal(s.currentId, null);
  assert.deepEqual(s.rollbackTargets, []);
});

test("build log diagnosis finds the real cause from the bottom up", () => {
  const clues = diagnoseBuildLog([
    "Installing dependencies...",
    "./app/page.tsx",
    "Module not found: Can't resolve '@/components/Hero'",
    "Type error: Property 'x' does not exist on type 'Y'.",
    'Error: Command "npm run build" exited with 1',
  ]);
  const codes = clues.map((c) => c.code);
  assert.deepEqual(codes.slice(0, 3), ["command_failed", "type_error", "module_not_found"]);
  assert.match(clues[1].line, /Property 'x'/);
  assert.deepEqual(diagnoseBuildLog(["all good", "Build Completed"]), []);
  const env = diagnoseBuildLog(["Error: Missing required env var NEXT_PUBLIC_SUPABASE_URL"]);
  assert.equal(env[0]?.code, "missing_env");
});

test("runtime logs: parses stream+json lines, skips junk and partial lines", () => {
  const text = [
    JSON.stringify({ level: "error", message: "TypeError: cannot read 'id' of undefined", requestPath: "/api/book", responseStatusCode: 500, source: "serverless", timestampInMs: 2000 }),
    "not json",
    JSON.stringify({ level: "info", message: "ok", requestPath: "/", responseStatusCode: 200, timestampInMs: 1000 }),
    JSON.stringify({ level: "info", message: "", requestPath: "/api/pay", responseStatusCode: 502, timestampInMs: 3000 }),
    '{"level":"error","message":"cut off',
  ].join("\n");
  const lines = parseRuntimeLogs(text);
  assert.equal(lines.length, 3);
  const groups = groupRuntimeErrors(lines);
  assert.equal(groups.length, 2);
  assert.ok(groups.some((g) => g.message === "HTTP 502" && g.paths[0] === "/api/pay"));
  assert.ok(groups.some((g) => g.message.startsWith("TypeError") && g.statuses.includes(500)));
});

test("runtime errors group repeats despite ids and numbers", () => {
  const mk = (m: string, at: number) => ({ level: "error", message: m, path: "/x", status: 500, source: "serverless", at });
  const g = groupRuntimeErrors([mk("User 123 not found (req 6f1c1c1e-1d2b-4c3a-9e8f-0a1b2c3d4e5f)", 1), mk("User 987 not found (req 0a1b2c3d-1d2b-4c3a-9e8f-6f1c1c1e4e5f)", 5), mk("Timeout", 2)]);
  assert.equal(g[0].count, 2);
  assert.equal(g[0].lastAt, 5);
  assert.equal(errorSignature("abc 42 deadbeefdeadbeef00"), "abc <n> <hex>");
});

test("problem text maps to areas; focus keeps relevant checks first", () => {
  assert.deepEqual(areasForProblem("Sign-up emails never arrive"), ["email", "database"]);
  assert.ok(areasForProblem("the site is down with a 500").includes("website"));
  assert.ok(areasForProblem("my changes don't show after I push").includes("hosting"));
  assert.deepEqual(areasForProblem(""), []);
  const checks = [check({ key: "w", area: "website", status: "ok" }), check({ key: "e", area: "email", status: "warn" }), check({ key: "d", area: "domains", status: "fail" })];
  assert.deepEqual(focusChecks(checks, ["email"]).map((c) => c.key), ["e", "d"]);
  assert.deepEqual(focusChecks(checks, []).map((c) => c.key), ["e", "d"]);
});

test("describeHealth is plain text with a line per check", () => {
  const t = describeHealth({ overall: "fail", checks: [check({ title: "Database", detail: "Paused", status: "fail" })] });
  assert.equal(t, "Overall: Problem\n✗ Database: Paused");
});

test("Supabase health and size parsing tolerate odd payloads", () => {
  assert.deepEqual(parseServiceHealth([{ name: "db", healthy: true, status: "ACTIVE_HEALTHY" }, { name: "auth", status: "WEIRD", error: "x" }, null, { status: "UNHEALTHY" }]), [
    { name: "db", status: "ACTIVE_HEALTHY", error: null },
    { name: "auth", status: "UNKNOWN", error: "x" },
  ]);
  assert.deepEqual(parseServiceHealth({}), []);
  assert.equal(parseDbSize([{ bytes: "8355711" }]), 8355711);
  assert.equal(parseDbSize([{ bytes: -1 }]), null);
  assert.equal(parseDbSize(null), null);
});

test("stored health rows rebuild a report and drop unknown repair kinds", () => {
  const r = reportFromRows([
    { run_id: "r1", area: "database", check_key: "database", status: "fail", summary: "Paused", details: { title: "Database", repairs: ["restore_database", "format_disk" as never] }, checked_at: "2026-12-12T10:00:00Z" },
    { run_id: "r1", area: "website", check_key: "website", status: "ok", summary: "Up", details: {}, checked_at: "2026-12-12T10:00:00Z" },
  ]);
  assert.ok(r);
  assert.equal(r.overall, "fail");
  assert.deepEqual(r.checks[0].repairs, ["restore_database"]);
  assert.equal(r.checks[1].title, "website");
  assert.equal(reportFromRows([]), null);
});

test("Stage 8a tools are live; 8b tools are not advertised yet", () => {
  assert.equal(MAGIC_MCP_LIVE_STAGE, 8);
  const live = new Map(liveTools().map((t) => [t.name, t]));
  for (const n of ["magic_health_check", "magic_diagnose", "magic_plan_repair", "magic_execute_repair", "magic_get_runtime_errors", "magic_get_database_health", "magic_rollback_deployment"]) assert.ok(live.has(n), n);
  for (const n of ["magic_health_check", "magic_diagnose", "magic_plan_repair", "magic_get_runtime_errors", "magic_get_database_health"]) assert.equal(live.get(n)!.scope, "magic:read", n);
  for (const n of ["magic_plan_nameserver_migration", "magic_configure_redirects", "magic_create_backup", "magic_security_audit", "magic_get_costs"]) {
    assert.ok(!live.has(n), `${n} should wait for 8b`);
    assert.equal(stageLabel(MAGIC_TOOLS.find((t) => t.name === n)!.stage), "8b");
  }
  const repair = live.get("magic_execute_repair")!;
  assert.equal(repair.input.safeParse({ projectId: "6f1c1c1e-1d2b-4c3a-9e8f-0a1b2c3d4e5f", repairs: ["format_disk"] }).success, false);
  assert.equal(repair.input.safeParse({ projectId: "6f1c1c1e-1d2b-4c3a-9e8f-0a1b2c3d4e5f", repairs: ["redeploy"], deploymentId: "../../x" }).success, false);
  assert.match(live.get("magic_rollback_deployment")!.description, /approval/i);
});
