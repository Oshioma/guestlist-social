// Stage 10 failure recovery: provider clients under timeouts, 5xx and rate
// limits; the setup engine after a worker dies mid-step, a rate limit with
// Retry-After, a step timing out, and a provider that keeps failing. Everything
// must either resume cleanly or stop with a clear message: never loop, never
// repeat a write, never lose a job.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";

process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-role";
process.env.MAGIC_ENCRYPTION_KEY = randomBytes(32).toString("base64");

const DB = process.env.MAGIC_TEST_DB_URL!;
const sql = (s: string) => execFileSync("psql", [DB, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-c", s]).toString().trim();

const { vercelRequest } = await import("@/lib/magic/providers/vercel/api");
const { githubRequest } = await import("@/lib/magic/providers/github/api");
const { supabaseRequest } = await import("@/lib/magic/providers/supabase/api");
const { resendRequest } = await import("@/lib/magic/providers/resend/api");
const { ProviderError } = await import("@/lib/magic/providers/types");
const eng = await import("@/lib/magic/workflow/engine");
const { STEP_DEFINITIONS, stepsForPlan } = await import("@/lib/magic/workflow/definition");
const { createAdminClient } = await import("@/lib/supabase/admin");
const { inferSetupPlan } = await import("@/lib/magic/requirements");

// ── provider clients ───────────────────────────────────────────────────────

type Client = (fetchImpl: typeof fetch, method: "GET" | "POST", opts?: Record<string, unknown>) => Promise<unknown>;
const TOKEN = ["tok", "recovery", "z".repeat(12)].join("_");
const CLIENTS: Record<string, Client> = {
  vercel: (f, m, o) => vercelRequest(TOKEN, m, "/v9/projects", { fetchImpl: f, ...o }),
  github: (f, m, o) => githubRequest(TOKEN, m, "/user/repos", { fetchImpl: f, ...o }),
  supabase: (f, m, o) => supabaseRequest(TOKEN, m, "/v1/projects", { fetchImpl: f, ...o }),
  resend: (f, m, o) => resendRequest(TOKEN, m, "/domains", { fetchImpl: f, ...o }),
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** A scripted fetch: each call takes the next response (a function may hang). */
function scripted(steps: (() => Promise<Response>)[]) {
  let i = 0;
  const f = (async (_url: string, init?: RequestInit) => {
    const step = steps[Math.min(i++, steps.length - 1)];
    return new Promise<Response>((resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      step().then(resolve, reject);
    });
  }) as unknown as typeof fetch;
  return { f, calls: () => i };
}
const hang = () => new Promise<Response>(() => {});

for (const [name, client] of Object.entries(CLIENTS)) {
  test(`${name}: a request that hangs is cut off and reported as a temporary outage`, async () => {
    const s = scripted([hang]);
    const t0 = Date.now();
    await assert.rejects(client(s.f, "POST", { timeoutMs: 150 }), (e: unknown) => e instanceof ProviderError && e.kind === "unavailable");
    assert.ok(Date.now() - t0 < 3_000, "gave up promptly");
    assert.equal(s.calls(), 1, "a write is never retried blindly");
  });

  test(`${name}: reads ride out a brief 5xx; writes don't repeat`, async () => {
    const ok = () => Promise.resolve(json(200, { ok: true }));
    const down = () => Promise.resolve(json(503, { error: { message: "down" } }));
    const r = scripted([down, ok]);
    await client(r.f, "GET");
    assert.equal(r.calls(), 2);
    const w = scripted([down, ok]);
    await assert.rejects(client(w.f, "POST"), (e: unknown) => e instanceof ProviderError && e.kind === "unavailable");
    assert.equal(w.calls(), 1, "POST not repeated");
  });

  test(`${name}: a rate limit carries the provider's Retry-After`, async () => {
    const limited = () => Promise.resolve(json(429, { error: { message: "slow down", code: "rate_limited" } }, { "retry-after": "120" }));
    const s = scripted([limited]);
    await assert.rejects(client(s.f, "GET"), (e: unknown) => {
      assert.ok(e instanceof ProviderError);
      assert.equal(e.kind, "rate_limited");
      assert.ok((e.retryAfterMs ?? 0) >= 60_000, `retryAfterMs ${e.retryAfterMs}`);
      return true;
    });
    assert.equal(s.calls(), 1, "a long rate limit isn't hammered");
  });
}

// ── engine ─────────────────────────────────────────────────────────────────

const calls: string[] = [];
const behaviour: Record<string, () => Promise<unknown>> = {};
const runners = Object.fromEntries(
  STEP_DEFINITIONS.map((d) => [
    d.key,
    async () => {
      calls.push(d.key);
      if (behaviour[d.key]) return behaviour[d.key]();
      return { kind: "completed", note: `${d.key} done` };
    },
  ])
) as never;

const USER = "00000000-0000-0000-0000-0000000010c1";
let acct = "";
const actor = () => ({ accountId: acct, userId: USER, supabase: createAdminClient(), plan: {} as never, canWrite: true, via: "user" as const });
const plan = inferSetupPlan({ siteType: "business", needsAccounts: "no", needsEmail: "no", needsPayments: "no", hasDomain: "no" });
const firstKey = stepsForPlan(plan)[0].key;
// A step that may be retried (the first steps are single-attempt by design).
const retryKey = stepsForPlan(plan).find((d) => d.maxAttempts > 1)!.key;
function newProject(slug: string) {
  const pj = JSON.stringify(plan).replace(/'/g, "''");
  return sql(`insert into public.magic_projects (account_id, name, slug, status, setup_plan) values ('${acct}', '${slug}', '${slug}', 'planned', '${pj}'::jsonb) returning id`);
}
const run = () => eng.runDueJobs({ budgetMs: 20_000, worker: "recovery", runners });
const dueNow = (wf: string) => sql(`update public.magic_jobs set run_after = now() - interval '1 second' where workflow_id = '${wf}' and status = 'queued'`);
const wfStatus = (wf: string) => sql(`select status from public.magic_workflows where id = '${wf}'`);
const step = (wf: string, key: string, col = "status") => sql(`select ${col} from public.magic_workflow_steps where workflow_id = '${wf}' and step_key = '${key}'`);

test("engine seed", () => {
  sql(`insert into auth.users (id, email) values ('${USER}', 'rec@e2e.test') on conflict do nothing`);
  acct = sql(`select public.magic_ensure_account('${USER}', 'Recovery Co')`);
});

test("a worker that died mid-step: the stale lock is reclaimed and the setup finishes, each step once", async () => {
  const p = newProject("rec-dead-worker");
  const { setup } = await eng.startSetup(actor(), p, { origin: "https://example.test" });
  // Simulate a worker that claimed the first job, marked the step running, then vanished.
  sql(`update public.magic_jobs set status = 'running', locked_at = now() - interval '10 minutes', locked_by = 'ghost', attempts = 1 where workflow_id = '${setup.id}' and status = 'queued'`);
  sql(`update public.magic_workflow_steps set status = 'running', started_at = now() - interval '10 minutes' where workflow_id = '${setup.id}' and step_key = '${firstKey}'`);
  calls.length = 0;
  await run();
  assert.equal(wfStatus(setup.id), "completed");
  assert.deepEqual(calls, stepsForPlan(plan).map((d) => d.key), "every step ran exactly once");
  assert.equal(sql(`select count(*) from public.magic_jobs where workflow_id = '${setup.id}' and status in ('queued','running')`), "0");
});

test("a fresh lock is left alone (another worker is still on it)", async () => {
  const p = newProject("rec-live-worker");
  const { setup } = await eng.startSetup(actor(), p, { origin: "https://example.test" });
  sql(`update public.magic_jobs set status = 'running', locked_at = now(), locked_by = 'busy' where workflow_id = '${setup.id}' and status = 'queued'`);
  calls.length = 0;
  assert.equal((await run()).ran, 0);
  assert.deepEqual(calls, []);
  sql(`update public.magic_jobs set status = 'cancelled' where workflow_id = '${setup.id}'`);
});

test("a rate limit with Retry-After: the retry waits at least as long as the provider asked", async () => {
  const p = newProject("rec-rate-limit");
  let n = 0;
  behaviour[retryKey] = async () => {
    if (n++ === 0) throw new ProviderError("vercel", "rate_limited", "Vercel: slow down", 5 * 60_000);
    return { kind: "completed", note: "ok" };
  };
  const { setup } = await eng.startSetup(actor(), p, { origin: "https://example.test" });
  await run();
  assert.equal(step(setup.id, retryKey), "retrying");
  const waitS = Number(sql(`select extract(epoch from (run_after - now()))::int from public.magic_jobs where workflow_id = '${setup.id}' and status = 'queued'`));
  assert.ok(waitS >= 280, `waited ${waitS}s, asked 300s`);
  assert.equal(Number(step(setup.id, retryKey, "extract(epoch from (next_attempt_at - now()))::int")) >= 280, true);
  dueNow(setup.id);
  await run();
  assert.equal(wfStatus(setup.id), "completed");
  delete behaviour[retryKey];
});

test("a provider that keeps failing: bounded attempts, then a clear stop; Resume starts that step afresh", async () => {
  const p = newProject("rec-outage");
  behaviour[retryKey] = async () => {
    throw new ProviderError("github", "unavailable", "GitHub is down");
  };
  const { setup } = await eng.startSetup(actor(), p, { origin: "https://example.test" });
  const max = Number(step(setup.id, retryKey, "max_attempts"));
  for (let i = 0; i < max + 2; i++) {
    dueNow(setup.id);
    await run();
  }
  assert.equal(step(setup.id, retryKey), "failed");
  assert.equal(Number(step(setup.id, retryKey, "attempts")), max, "stopped at the limit, no runaway loop");
  assert.equal(wfStatus(setup.id), "failed");
  assert.match(sql(`select last_error from public.magic_workflows where id = '${setup.id}'`), /GitHub is down/);
  assert.equal(sql(`select count(*) from public.magic_jobs where workflow_id = '${setup.id}' and status in ('queued','running')`), "0", "nothing left spinning");
  delete behaviour[retryKey];
  await eng.resumeSetup(actor(), setup.id);
  assert.equal(step(setup.id, retryKey, "attempts"), "0");
  dueNow(setup.id);
  await run();
  assert.equal(wfStatus(setup.id), "completed");
});

test("a step that never answers is timed out and retried, not left running", async () => {
  const p = newProject("rec-timeout");
  const def = STEP_DEFINITIONS.find((d) => d.key === retryKey)!;
  const original = def.timeoutMs;
  (def as { timeoutMs: number }).timeoutMs = 200;
  let n = 0;
  behaviour[retryKey] = async () => {
    if (n++ === 0) return new Promise(() => {});
    return { kind: "completed", note: "ok" };
  };
  try {
    const { setup } = await eng.startSetup(actor(), p, { origin: "https://example.test" });
    await run();
    assert.equal(step(setup.id, retryKey), "retrying");
    dueNow(setup.id);
    await run();
    assert.equal(wfStatus(setup.id), "completed");
  } finally {
    (def as { timeoutMs: number }).timeoutMs = original;
    delete behaviour[retryKey];
  }
});
