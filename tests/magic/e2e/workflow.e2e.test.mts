// Stage 6 engine e2e: lib/magic/workflow/engine.ts against the throwaway
// Postgres (through fake-postgrest), with injected step runners.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";

process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-role";
process.env.MAGIC_ENCRYPTION_KEY = randomBytes(32).toString("base64");

const DB = process.env.MAGIC_TEST_DB_URL!;
const sql = (s: string) => execFileSync("psql", [DB, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-c", s]).toString().trim();

const eng = await import("@/lib/magic/workflow/engine");
const { STEP_DEFINITIONS, stepsForPlan } = await import("@/lib/magic/workflow/definition");
const { createAdminClient } = await import("@/lib/supabase/admin");
const { MagicError } = await import("@/lib/magic/server/projects");
const { ProviderError } = await import("@/lib/magic/providers/types");
const { inferSetupPlan } = await import("@/lib/magic/requirements");

type Runner = (c: { step: { key: string } }) => Promise<unknown>;
const calls: string[] = [];
const behaviour: Record<string, Runner> = {};
const runners = Object.fromEntries(
  STEP_DEFINITIONS.map((d) => [
    d.key,
    async (c: { step: { key: string } }) => {
      calls.push(d.key);
      if (behaviour[d.key]) return behaviour[d.key](c);
      return { kind: "completed", note: `${d.key} done` };
    },
  ])
) as never;

const USER = "00000000-0000-0000-0000-00000000e6a1";
const OTHER = "00000000-0000-0000-0000-00000000e6b1";
let acct = "", other = "";
const actor = (a = acct, u = USER, canWrite = true) => ({ accountId: a, userId: u, supabase: createAdminClient(), plan: {} as never, canWrite, via: "user" as const });
const staticPlan = inferSetupPlan({ siteType: "business", needsAccounts: "no", needsEmail: "no", needsPayments: "no", hasDomain: "no" });
const nSteps = stepsForPlan(staticPlan).length;
function newProject(slug: string, account = acct) {
  const pj = JSON.stringify(staticPlan).replace(/'/g, "''");
  return sql(`insert into public.magic_projects (account_id, name, slug, status, setup_plan) values ('${account}', '${slug}', '${slug}', 'planned', '${pj}'::jsonb) returning id`);
}
const run = (workflowId?: string) => eng.runDueJobs({ budgetMs: 20_000, worker: "e2e", runners, workflowId });
const dueNow = (wf: string) => sql(`update public.magic_jobs set run_after = now() - interval '1 second' where workflow_id = '${wf}' and status = 'queued'`);
const wfStatus = (wf: string) => sql(`select status from public.magic_workflows where id = '${wf}'`);
const stepStatus = (wf: string, key: string) => sql(`select status from public.magic_workflow_steps where workflow_id = '${wf}' and step_key = '${key}'`);
const projectStatus = (p: string) => sql(`select status from public.magic_projects where id = '${p}'`);

test("seed", () => {
  sql(`insert into auth.users (id, email) values ('${USER}', 'a6@e2e.test'), ('${OTHER}', 'b6@e2e.test') on conflict do nothing`);
  acct = sql(`select public.magic_ensure_account('${USER}', 'A6 Co')`);
  other = sql(`select public.magic_ensure_account('${OTHER}', 'B6 Co')`);
});

test("happy path: every step runs once, in order; website goes live; second start reuses the live setup", async () => {
  const p = newProject("wf-happy");
  calls.length = 0;
  const { setup, started } = await eng.startSetup(actor(), p, { origin: "https://example.test" });
  assert.ok(started);
  assert.equal(setup.steps.length, nSteps);
  assert.equal(projectStatus(p), "provisioning");
  const again = await eng.startSetup(actor(), p, { origin: "https://example.test" });
  assert.equal(again.started, false);
  assert.equal(again.setup.id, setup.id);
  const { ran } = await run();
  assert.equal(ran, nSteps);
  assert.deepEqual(calls, stepsForPlan(staticPlan).map((d) => d.key));
  assert.equal(wfStatus(setup.id), "completed");
  assert.equal(projectStatus(p), "active");
  assert.equal(sql(`select count(*) from public.magic_jobs where workflow_id = '${setup.id}' and status in ('queued','running')`), "0");
  assert.equal(sql(`select count(*) from public.magic_operation_logs where details->>'workflow_id' = '${setup.id}' and action = 'workflow.completed'`), "1");
  // Another account can't see it.
  await assert.rejects(eng.getSetupStatus(actor(other, OTHER), p), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  await assert.rejects(eng.resumeSetup(actor(other, OTHER), setup.id), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  await assert.rejects(eng.cancelSetup(actor(other, OTHER), setup.id), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  await assert.rejects(eng.startSetup(actor(acct, USER, false), p, { origin: "x" }), (e: unknown) => e instanceof MagicError && e.code === "forbidden");
});

test("provider outage is retried with backoff, then continues", async () => {
  const p = newProject("wf-retry");
  let n = 0;
  behaviour.create_repository = async () => {
    if (n++ === 0) throw new ProviderError("github", "unavailable", "GitHub is having a moment");
    return { kind: "completed", note: "repo" };
  };
  const { setup } = await eng.startSetup(actor(), p, { origin: "https://example.test" });
  await run();
  assert.equal(stepStatus(setup.id, "create_repository"), "retrying");
  assert.equal(wfStatus(setup.id), "retrying");
  assert.equal(sql(`select attempts from public.magic_workflow_steps where workflow_id = '${setup.id}' and step_key = 'create_repository'`), "1");
  assert.equal(sql(`select (run_after > now()) from public.magic_jobs where workflow_id = '${setup.id}' and status = 'queued'`), "t", "backoff in the future");
  assert.equal((await run()).ran, 0, "not due yet");
  dueNow(setup.id);
  await run();
  assert.equal(wfStatus(setup.id), "completed");
  delete behaviour.create_repository;
});

test("a problem the person must fix stops the setup; Resume retries that step afresh", async () => {
  const p = newProject("wf-person");
  let fail = true;
  behaviour.create_hosting_project = async () => {
    if (fail) throw new ProviderError("vercel", "forbidden", "Vercel said no");
    return { kind: "completed", note: "hosting" };
  };
  const { setup } = await eng.startSetup(actor(), p, { origin: "https://example.test" });
  await run();
  assert.equal(wfStatus(setup.id), "failed");
  assert.equal(stepStatus(setup.id, "create_hosting_project"), "failed");
  assert.equal(projectStatus(p), "attention");
  assert.match(sql(`select last_error from public.magic_workflows where id = '${setup.id}'`), /Vercel said no/);
  fail = false;
  const v = await eng.resumeSetup(actor(), setup.id);
  assert.equal(v.status, "queued");
  assert.equal(sql(`select attempts from public.magic_workflow_steps where workflow_id = '${setup.id}' and step_key = 'create_hosting_project'`), "0");
  await run();
  assert.equal(wfStatus(setup.id), "completed");
  delete behaviour.create_hosting_project;
});

test("waiting: recheck is scheduled; a nudge brings it forward; overlong waits stop with a clear message", async () => {
  const p = newProject("wf-wait");
  let waiting = true;
  behaviour.request_authorisations = async () =>
    waiting ? { kind: "waiting", wait: "awaiting_authorisation", note: "Connect Vercel", output: { connect_url: "https://example.test/magic/connect" } } : { kind: "completed", note: "all connected" };
  const { setup } = await eng.startSetup(actor(), p, { origin: "https://example.test" });
  await run();
  assert.equal(wfStatus(setup.id), "awaiting_authorisation");
  const st = await eng.getSetupStatus(actor(), p);
  const step = st!.steps.find((s) => s.key === "request_authorisations")!;
  assert.equal(step.actionUrl, "https://example.test/magic/connect");
  assert.equal(step.note, "Connect Vercel");
  assert.equal((await run()).ran, 0, "recheck not due yet");
  // The person connects; the OAuth callback nudges.
  waiting = false;
  assert.equal(await eng.nudgeSetup(acct, p), setup.id);
  await run(setup.id);
  assert.equal(wfStatus(setup.id), "completed");
  // Overlong wait.
  const p2 = newProject("wf-wait-long");
  waiting = true;
  const { setup: s2 } = await eng.startSetup(actor(), p2, { origin: "https://example.test" });
  await run();
  sql(`update public.magic_workflow_steps set waiting_since = now() - interval '4 days' where workflow_id = '${s2.id}' and step_key = 'request_authorisations'`);
  dueNow(s2.id);
  await run();
  assert.equal(wfStatus(s2.id), "failed");
  delete behaviour.request_authorisations;
});

test("cancel: queued work is dropped, nothing runs afterwards, project goes back to planned", async () => {
  const p = newProject("wf-cancel");
  behaviour.request_authorisations = async () => ({ kind: "waiting", wait: "awaiting_authorisation", note: "Connect" });
  const { setup } = await eng.startSetup(actor(), p, { origin: "https://example.test" });
  await run();
  await eng.cancelSetup(actor(), setup.id);
  assert.equal(wfStatus(setup.id), "cancelled");
  assert.equal(projectStatus(p), "planned");
  dueNow(setup.id);
  calls.length = 0;
  assert.equal((await run()).ran, 0);
  assert.deepEqual(calls, []);
  await assert.rejects(eng.resumeSetup(actor(), setup.id), /finished/);
  // A new setup may start after a cancel.
  delete behaviour.request_authorisations;
  const again = await eng.startSetup(actor(), p, { origin: "https://example.test" });
  assert.ok(again.started);
  await run();
  assert.equal(wfStatus(again.setup.id), "completed");
});

test("cancel while a step is running: its result is not recorded and the next step never starts", async () => {
  const p = newProject("wf-cancel-mid");
  let wfId = "";
  behaviour.create_repository = async () => {
    await eng.cancelSetup(actor(), wfId);
    return { kind: "completed", note: "repo" };
  };
  const { setup } = await eng.startSetup(actor(), p, { origin: "https://example.test" });
  wfId = setup.id;
  calls.length = 0;
  await run();
  assert.equal(wfStatus(setup.id), "cancelled");
  assert.ok(!calls.includes("initialise_starter"));
  assert.equal(sql(`select count(*) from public.magic_jobs where workflow_id = '${setup.id}' and status in ('queued','running')`), "0");
  delete behaviour.create_repository;
});

test("two workers at once: every step still runs exactly once", async () => {
  const p = newProject("wf-race");
  calls.length = 0;
  const { setup } = await eng.startSetup(actor(), p, { origin: "https://example.test" });
  await Promise.all([run(), run(), run()]);
  assert.equal(wfStatus(setup.id), "completed");
  assert.equal(calls.length, nSteps, `ran ${calls.join(",")}`);
  assert.equal(new Set(calls).size, nSteps);
});

test("the engine stops if the person who started it loses edit rights", async () => {
  const p = newProject("wf-role");
  const { setup } = await eng.startSetup(actor(), p, { origin: "https://example.test" });
  sql(`update public.magic_memberships set role = 'member' where account_id = '${acct}' and user_id = '${USER}'`);
  calls.length = 0;
  await run();
  assert.deepEqual(calls, [], "no step ran without edit rights");
  assert.equal(wfStatus(setup.id), "failed");
  assert.match(sql(`select last_error from public.magic_workflows where id = '${setup.id}'`), /can no longer make changes/);
  sql(`update public.magic_memberships set role = 'owner' where account_id = '${acct}' and user_id = '${USER}'`);
  await eng.resumeSetup(actor(), setup.id);
  await run();
  assert.equal(wfStatus(setup.id), "completed");
});

test("a crashed job is put back in the queue, not lost", async () => {
  const p = newProject("wf-crash");
  const { setup } = await eng.startSetup(actor(), p, { origin: "https://example.test" });
  // Make runJob itself throw: a runner that returns garbage the engine can't read.
  behaviour.collect_requirements = async () => null;
  await run();
  const job = sql(`select status || '|' || (run_after > now())::text from public.magic_jobs where workflow_id = '${setup.id}' order by created_at desc limit 1`);
  assert.equal(job, "queued|true");
  delete behaviour.collect_requirements;
  dueNow(setup.id);
  sql(`update public.magic_workflow_steps set status = 'queued' where workflow_id = '${setup.id}' and step_key = 'collect_requirements'`);
  await run();
  assert.equal(wfStatus(setup.id), "completed");
});
