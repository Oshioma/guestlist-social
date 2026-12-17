import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyFailure, finalStatus, isFinished, maxWaitMs, recheckDelayMs, workflowStatusFor } from "@/lib/magic/workflow/logic";
import { STEP_DEFINITIONS, backoffMs, stepsForPlan } from "@/lib/magic/workflow/definition";
import { safeLiveUrl, needsDatabase } from "@/lib/magic/workflow/steps";
import { inferSetupPlan } from "@/lib/magic/requirements";
import { MAGIC_TOOLS, MAGIC_MCP_LIVE_STAGE } from "@/lib/magic/mcp/catalog";
import { liveTools } from "@/lib/magic/mcp/tools";
import { MagicError } from "@/lib/magic/server/projects";
import { ProviderError } from "@/lib/magic/providers/types";

test("failures: the person must act on validation/permission/limits; provider outages are retried", () => {
  assert.equal(classifyFailure(new MagicError("validation", "x")), "needs_person");
  assert.equal(classifyFailure(new MagicError("forbidden", "x")), "needs_person");
  assert.equal(classifyFailure(new MagicError("limit_reached", "x")), "needs_person");
  assert.equal(classifyFailure(new MagicError("internal", "x")), "retry");
  assert.equal(classifyFailure(new ProviderError("vercel", "unavailable", "x")), "retry");
  assert.equal(classifyFailure(new ProviderError("vercel", "rate_limited", "x")), "retry");
  assert.equal(classifyFailure(new ProviderError("supabase", "quota", "x")), "needs_person");
  assert.equal(classifyFailure(new ProviderError("github", "unauthorised", "x")), "needs_person");
  assert.equal(classifyFailure(new Error("boom") as never), "retry");
  assert.equal(classifyFailure(null), "retry");
});

test("waiting: quick rechecks first, slower later; bounded waits", () => {
  assert.equal(recheckDelayMs("awaiting_external_verification", 0), 15_000);
  assert.equal(recheckDelayMs("awaiting_external_verification", 10 * 60_000), 60_000);
  assert.equal(recheckDelayMs("awaiting_approval", 0), 20_000);
  assert.equal(recheckDelayMs("awaiting_approval", 3600_000), 300_000);
  assert.equal(recheckDelayMs("awaiting_authorisation", 0), 30_000);
  assert.ok(maxWaitMs("awaiting_approval") > 24 * 3600_000, "outlives the approval's 24h expiry");
  assert.ok(maxWaitMs("awaiting_external_verification") < 3600_000);
});

test("workflow status follows the current step; final status is honest about skipped-not-available steps", () => {
  assert.equal(workflowStatusFor("awaiting_approval"), "awaiting_approval");
  assert.equal(workflowStatusFor("running"), "running");
  assert.equal(workflowStatusFor("failed"), "failed");
  assert.equal(workflowStatusFor("pending"), "queued");
  assert.equal(finalStatus([{ status: "completed" }, { status: "skipped", output: { note: "no db" } }]), "completed");
  assert.equal(finalStatus([{ status: "completed" }, { status: "skipped", output: { notAvailableYet: true } }]), "partially_complete");
  assert.ok(isFinished("completed") && isFinished("skipped") && !isFinished("failed"));
});

test("backoff has full jitter and a 10 minute cap", () => {
  assert.equal(backoffMs(1, () => 0), 0);
  assert.equal(backoffMs(1, () => 0.999999), 4_999);
  assert.ok(backoffMs(30, () => 0.999999) <= 10 * 60_000);
});

test("steps follow the plan: static site skips the database; booking site includes it with approval", () => {
  const staticPlan = inferSetupPlan({ siteType: "business", needsAccounts: "no", needsEmail: "no", needsPayments: "no", hasDomain: "no" });
  const keys = stepsForPlan(staticPlan).map((s) => s.key);
  assert.ok(!keys.includes("create_database") && !keys.includes("verify_authentication"));
  assert.ok(!keys.includes("configure_domain"));
  assert.equal(keys[0], "collect_requirements");
  assert.equal(keys.at(-1), "complete");
  assert.equal(needsDatabase(staticPlan), false);
  const booking = inferSetupPlan({ siteType: "booking", needsAccounts: "yes", needsEmail: "no", needsPayments: "no", hasDomain: "no" });
  const bk = stepsForPlan(booking);
  assert.ok(bk.find((s) => s.key === "create_database")?.requiresApproval);
  assert.ok(bk.some((s) => s.key === "verify_authentication"));
  for (const d of STEP_DEFINITIONS) assert.ok(d.timeoutMs <= 60_000, `${d.key} timeout fits the tick`);
});

test("live-site check only fetches Vercel addresses or the site's own domain", () => {
  assert.ok(safeLiveUrl("https://kate.vercel.app"));
  assert.ok(safeLiveUrl("https://shop.example.com/x", "shop.example.com"));
  assert.equal(safeLiveUrl("http://kate.vercel.app"), null);
  assert.equal(safeLiveUrl("https://169.254.169.254/latest"), null);
  assert.equal(safeLiveUrl("https://evil.test"), null);
  assert.equal(safeLiveUrl("https://a.b.vercel.app"), null);
  assert.equal(safeLiveUrl("https://kate.vercel.app:8443"), null);
  assert.equal(safeLiveUrl("https://user:pw@kate.vercel.app"), null);
  assert.equal(safeLiveUrl("not a url"), null);
});

test("Stage 6 tools are live; nothing 'sensitive' is advertised; apply_migration is gone", () => {
  assert.ok(MAGIC_MCP_LIVE_STAGE >= 6);
  const live = new Set(liveTools().map((t) => t.name));
  for (const n of ["magic_execute_setup", "magic_get_setup_status", "magic_resume_setup", "magic_verify_infrastructure"]) assert.ok(live.has(n), n);
  assert.ok(!MAGIC_TOOLS.some((t) => t.name === "magic_apply_migration"));
  assert.ok(!MAGIC_TOOLS.some((t) => t.stage <= 6 && t.sensitivity === "sensitive"));
  const exec = liveTools().find((t) => t.name === "magic_execute_setup")!;
  assert.equal(exec.scope, "magic:write");
  assert.equal(exec.readOnly, false);
});

test("retryDelayMs: never sooner than the provider asked, floored and capped", async () => {
  const { retryDelayMs } = await import("@/lib/magic/workflow/logic");
  assert.equal(retryDelayMs(1_000, 2_000, null), 2_000);
  assert.equal(retryDelayMs(9_000, 2_000, {}), 9_000);
  assert.equal(retryDelayMs(1_000, 2_000, { retryAfterMs: 120_000 }), 120_000);
  assert.equal(retryDelayMs(1_000, 2_000, { retryAfterMs: "soon" }), 2_000);
  assert.equal(retryDelayMs(1_000, 2_000, { retryAfterMs: 86_400_000 }), 15 * 60_000);
});
