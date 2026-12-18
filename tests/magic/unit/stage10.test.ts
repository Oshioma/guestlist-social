import { test } from "node:test";
import assert from "node:assert/strict";
import { readinessChecklist, MAGIC_CRON_JOBS } from "@/lib/magic/server/readiness";

const allJobs = MAGIC_CRON_JOBS.map((name) => ({ name, schedule: "* * * * *", active: true }));
const env = (names: string[]) => ({ set: (n: string) => names.includes(n) });

test("readiness: database + cron are checked by name, paused jobs count as missing", () => {
  const ok = readinessChecklist({ pg_cron: true, call_app_cron: true, cron_jobs: allJobs, tables: 32 }, env(["CRON_SECRET"]));
  assert.equal(ok.find((i) => i.key === "db")?.state, "ok");
  assert.equal(ok.find((i) => i.key === "cron")?.state, "ok");
  assert.equal(ok.find((i) => i.key === "cron-secret")?.state, "ok");
  const paused = readinessChecklist({ pg_cron: true, call_app_cron: true, cron_jobs: allJobs.map((j) => (j.name === "magic-workflow-tick" ? { ...j, active: false } : j)), tables: 32 }, env([]));
  const cron = paused.find((i) => i.key === "cron")!;
  assert.equal(cron.state, "missing");
  assert.match(cron.detail, /magic-workflow-tick/);
  assert.equal(paused.find((i) => i.key === "cron-secret")?.state, "missing");
});

test("readiness: no database report fails closed", () => {
  const items = readinessChecklist(null, env([]));
  assert.equal(items.find((i) => i.key === "db")?.state, "missing");
  assert.equal(items.find((i) => i.key === "cron")?.state, "missing");
});

test("readiness: optional items never block (Stripe billing, the sign-up switch itself)", () => {
  const items = readinessChecklist({ pg_cron: true, call_app_cron: true, cron_jobs: allJobs, tables: 32 }, env([]));
  for (const key of ["billing", "signup", "provider-stripe"]) assert.notEqual(items.find((i) => i.key === key)?.state, "missing", key);
});

test("readiness: details name settings, never values", () => {
  const prev = process.env.MAGIC_ENCRYPTION_KEY;
  process.env.MAGIC_ENCRYPTION_KEY = "c2VjcmV0LXZhbHVlLXRoYXQtbXVzdC1ub3QtbGVhay0xMjM0NTY3OA==";
  try {
    const blob = JSON.stringify(readinessChecklist(null, env([])));
    assert.ok(!blob.includes(process.env.MAGIC_ENCRYPTION_KEY));
  } finally {
    if (prev === undefined) delete process.env.MAGIC_ENCRYPTION_KEY;
    else process.env.MAGIC_ENCRYPTION_KEY = prev;
  }
});
