// Stage 10 tenant-isolation sweep: EVERY live MCP tool is called by workspace
// B against workspace A's website, approval and snapshot ids (arguments are
// generated from each tool's own input schema). Nothing of A's may come back,
// nothing of A's may change, and A's provider credentials must never be used.
// Also: approval pages / server-side services refuse A's ids for B, and the
// read-only service functions behave the same.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";

process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-role";
process.env.MAGIC_ENCRYPTION_KEY = randomBytes(32).toString("base64");
process.env.MAGIC_VERCEL_INTEGRATION_SLUG = "magic-setup";
process.env.MAGIC_VERCEL_CLIENT_ID = "oac_test";
process.env.MAGIC_VERCEL_CLIENT_SECRET = "vercel-client-secret";
process.env.MAGIC_SUPABASE_OAUTH_CLIENT_ID = "sb-client";
process.env.MAGIC_SUPABASE_OAUTH_CLIENT_SECRET = "sb-secret";
process.env.MAGIC_GITHUB_APP_SLUG = "magic-setup";
process.env.MAGIC_RESEND_DISABLED = "1";

const DB = process.env.MAGIC_TEST_DB_URL!;
const sql = (s: string) => execFileSync("psql", [DB, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-c", s]).toString().trim();

// A's secrets / identifiers that must never surface for B. Token-like values built at runtime.
const A_VERCEL_TOKEN = ["vca", "victim", "x".repeat(24)].join("_");
const A_SUPABASE_TOKEN = ["sbp", "victim", "y".repeat(24)].join("_");
const A_MARKERS = ["Victim Secret Site", "victim-secret-site", "prj_victim", "victimrefabcdefghijk", "Victim approval", "victim.example", "Victim Co"];

const providerCalls: { host: string; method: string; path: string; auth: string }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = input instanceof Request ? input : null;
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return realFetch(input, init);
  const headers = new Headers(init?.headers ?? req?.headers);
  providerCalls.push({ host: url.hostname, method: (init?.method ?? req?.method ?? "GET").toUpperCase(), path: url.pathname, auth: headers.get("authorization") ?? "" });
  if (url.hostname === "dns.google") return new Response(JSON.stringify({ Status: 3 }), { status: 200, headers: { "content-type": "application/json" } });
  return new Response(JSON.stringify({ error: { message: "fake provider: unavailable" } }), { status: 503, headers: { "content-type": "application/json" } });
}) as typeof fetch;

const { liveTools } = await import("@/lib/magic/mcp/tools");
const { handleMessage } = await import("@/lib/magic/mcp/jsonrpc");
const { explainError } = await import("@/lib/magic/mcp/tools");
const { createAdminClient } = await import("@/lib/supabase/admin");
const { getMagicPlan } = await import("@/lib/magic/config/plans");
const creds = await import("@/lib/magic/server/credentials");
const { z } = await import("zod");

const USER_A = "00000000-0000-0000-0000-0000000010a1";
const USER_B = "00000000-0000-0000-0000-0000000010b1";
let acctA = "", acctB = "", pA = "", pB = "", approvalA = "", snapshotA = "", workflowA = "";

test("seed: A has a website with hosting, a database, a domain, an approval, a snapshot and a setup; B has its own website", async () => {
  sql(`insert into auth.users (id, email) values ('${USER_A}', 'a@iso.test'), ('${USER_B}', 'b@iso.test') on conflict do nothing`);
  acctA = sql(`select public.magic_ensure_account('${USER_A}', 'Victim Co')`);
  acctB = sql(`select public.magic_ensure_account('${USER_B}', 'Attacker Co')`);
  pA = sql(`insert into public.magic_projects (account_id, name, slug, status, live_url, primary_domain, setup_plan, requirements) values ('${acctA}', 'Victim Secret Site', 'victim-secret-site', 'active', 'https://victim-secret-site.vercel.app', 'victim.example', '{"template":"saas","templateLabel":"SaaS","features":[],"services":[{"provider":"supabase","necessity":"required","reason":"x"}],"domainWorkflow":"external_dns","domain":"victim.example"}', '{"siteName":"Victim Secret Site"}') returning id`);
  pB = sql(`insert into public.magic_projects (account_id, name, slug, status) values ('${acctB}', 'Attacker Site', 'attacker-site', 'active') returning id`);
  const vconn = sql(`insert into public.magic_provider_connections (account_id, provider, status, external_account_id, external_account_name, metadata, connected_at) values ('${acctA}', 'vercel', 'connected', 'icfg_victim', 'Victim', '{"team_id":"team_v","kind":"team"}', now()) returning id`);
  const sconn = sql(`insert into public.magic_provider_connections (account_id, provider, status, external_account_id, external_account_name, metadata, connected_at) values ('${acctA}', 'supabase', 'connected', 'victim-org', 'Victim org', '{}', now()) returning id`);
  await creds.putCredential(acctA, vconn, "access_token", A_VERCEL_TOKEN, new Date(Date.now() + 3600_000));
  await creds.putCredential(acctA, sconn, "access_token", A_SUPABASE_TOKEN, new Date(Date.now() + 3600_000));
  sql(`insert into public.magic_provider_resources (account_id, project_id, connection_id, provider, resource_type, external_id, external_name, status) values
    ('${acctA}', '${pA}', '${vconn}', 'vercel', 'project', 'prj_victim', 'victim-secret-site', 'active'),
    ('${acctA}', '${pA}', '${sconn}', 'supabase', 'supabase_project', 'victimrefabcdefghijk', 'victim-db', 'active')`);
  sql(`insert into public.magic_domains (account_id, project_id, hostname, is_apex, is_canonical, workflow, connection_id, vercel_project_id) values ('${acctA}', '${pA}', 'victim.example', true, true, 'external_dns', '${vconn}', 'prj_victim')`);
  approvalA = sql(`insert into public.magic_approvals (account_id, project_id, action, risk, summary, plan) values ('${acctA}', '${pA}', 'vercel.set_production', 'high', 'Victim approval', '{"fingerprint":"f"}') returning id`);
  snapshotA = sql(`insert into public.magic_backups (account_id, project_id, provider, kind, status, summary, details) values ('${acctA}', '${pA}', 'magic', 'config_snapshot', 'completed', 'Victim snapshot', '{"version":1}') returning id`);
  workflowA = sql(`insert into public.magic_workflows (account_id, project_id, kind, status, idempotency_key, created_by) values ('${acctA}', '${pA}', 'initial_setup', 'failed', 'iso-wf', '${USER_A}') returning id`);
  sql(`insert into public.magic_email_configurations (account_id, project_id, sending_domain, status) values ('${acctA}', '${pA}', 'mail.victim.example', 'verified')`);
  sql(`insert into public.magic_project_context (account_id, project_id, decisions) values ('${acctA}', '${pA}', '["Victim decision"]') on conflict do nothing`);
});

/** Build plausible arguments from a tool's JSON schema, pointing every id at A's objects. */
function argsFor(schema: Record<string, unknown>): Record<string, unknown> {
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set((schema.required as string[] | undefined) ?? []);
  const out: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(props)) {
    const want = required.has(name) || /Id$/.test(name);
    if (!want) continue;
    out[name] = sample(name, p);
  }
  return out;
}

function sample(name: string, p: Record<string, unknown>): unknown {
  if (name === "projectId") return pA;
  if (name === "approvalId") return approvalA;
  if (name === "snapshotId") return snapshotA;
  if (name === "workflowId") return workflowA;
  if (Array.isArray(p.enum)) return p.enum[0];
  const anyOf = (p.anyOf ?? p.oneOf) as Record<string, unknown>[] | undefined;
  if (anyOf?.length) return sample(name, anyOf[0]);
  switch (p.type) {
    case "string":
      if (p.format === "uuid") return randomUUID();
      if (typeof p.pattern === "string" && p.pattern.includes("dpl_")) return "dpl_victim1";
      if (/domain|hostname|primary/i.test(name)) return "victim.example";
      if (p.format === "date-time" || /time|at$/i.test(name)) return new Date(Date.now() - 3600_000).toISOString();
      return "x".repeat(Math.max(1, Number(p.minLength ?? 1)));
    case "number":
    case "integer":
      return Number(p.minimum ?? 1);
    case "boolean":
      return false;
    case "array": {
      const min = Number(p.minItems ?? 0);
      const items = (p.items ?? { type: "string" }) as Record<string, unknown>;
      return Array.from({ length: min }, () => sample(name, items));
    }
    case "object":
      return argsFor(p);
    default:
      return "x";
  }
}

// Arguments that get past each tool's own input checks, so the ownership check is what refuses.
const OVERRIDES: Record<string, Record<string, unknown>> = {
  magic_update_requirements: { answers: { name: "Hijacked" } },
};

const snapshotOfA = () =>
  sql(`select md5(coalesce((select string_agg(t::text, '|' order by t::text) from (
      select row_to_json(p)::text t from public.magic_projects p where account_id = '${acctA}'
      union all select row_to_json(a)::text from public.magic_approvals a where account_id = '${acctA}'
      union all select row_to_json(d)::text from public.magic_domains d where account_id = '${acctA}'
      union all select row_to_json(w)::text from public.magic_workflows w where account_id = '${acctA}'
      union all select row_to_json(c)::text from public.magic_project_context c where account_id = '${acctA}'
      union all select row_to_json(b)::text from public.magic_backups b where account_id = '${acctA}'
      union all select row_to_json(r)::text from public.magic_provider_resources r where account_id = '${acctA}'
      union all select count(*)::text from public.magic_operation_logs where account_id = '${acctA}'
      union all select count(*)::text from public.magic_jobs where account_id = '${acctA}'
    ) x), ''))`);

test("every live MCP tool, called by B with A's ids: no data, no change, no use of A's credentials", async () => {
  const tools = liveTools();
  assert.ok(tools.length >= 50, `expected the full tool set, got ${tools.length}`);
  const before = snapshotOfA();
  const ctx = {
    origin: "https://magic.test",
    actor: { accountId: acctB, userId: USER_B, supabase: createAdminClient(), plan: getMagicPlan("agency"), canWrite: true, via: "claude" as const },
  };
  const env = {
    tools,
    ctx,
    serverInfo: { name: "magic-setup", title: "Magic Setup", version: "test" },
    instructions: "",
    scope: "magic:read magic:write",
    explainError,
    defaultTimeoutMs: 20_000,
  };
  const report: string[] = [];
  let n = 0;
  for (const tool of tools) {
    const schema = z.toJSONSchema(tool.input, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
    const args = { ...argsFor(schema), ...(OVERRIDES[tool.name] ?? {}) };
    const res = await handleMessage({ jsonrpc: "2.0", id: ++n, method: "tools/call", params: { name: tool.name, arguments: args } }, env as never);
    const blob = JSON.stringify(res);
    for (const m of A_MARKERS) {
      // The domain is an input we passed ourselves for some tools; it may be echoed back in a refusal, never as A's data.
      if (m === "victim.example" && JSON.stringify(args).includes(m)) continue;
      assert.ok(!blob.includes(m), `${tool.name} leaked "${m}": ${blob.slice(0, 400)}`);
    }
    const r = (res as { result?: { isError?: boolean } }).result;
    const first = (res as { result?: { content?: { text?: string }[] } }).result?.content?.[0]?.text ?? JSON.stringify((res as { error?: unknown }).error ?? "");
    report.push(`${tool.name}: ${r?.isError ? "refused" : (res as { error?: unknown }).error ? "rpc-error" : "ok (own data only)"} — ${first.replace(/\s+/g, " ").slice(0, 140)}`);
  }
  assert.equal(snapshotOfA(), before, "nothing of A's changed");
  for (const c of providerCalls) {
    assert.ok(!c.auth.includes(A_VERCEL_TOKEN) && !c.auth.includes(A_SUPABASE_TOKEN), `A's credential used: ${c.method} ${c.host}${c.path}`);
    assert.ok(!c.path.includes("prj_victim") && !c.path.includes("victimrefabcdefghijk"), `A's resource touched: ${c.method} ${c.host}${c.path}`);
  }
  // Every tool that takes a projectId must refuse A's.
  for (const tool of tools) {
    const schema = z.toJSONSchema(tool.input, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
    const takesProject = Object.keys((schema.properties ?? {}) as object).includes("projectId");
    const line = report.find((l) => l.startsWith(`${tool.name}:`))!;
    if (takesProject && (schema.required as string[] | undefined)?.includes("projectId")) {
      assert.match(line, /refused|rpc-error/, `${tool.name} accepted another workspace's website`);
      assert.match(line, /Website not found|approval request doesn't exist/, `${tool.name} refused for another reason before checking ownership: ${line}`);
    }
  }
  if (process.env.ISO_REPORT) (await import("node:fs")).writeFileSync(process.env.ISO_REPORT, report.join("\n"));
  console.log(`# swept ${tools.length} tools\n# ` + report.join("\n# "));
});

test("services refuse A's approval and workflow ids for B", async () => {
  const { getApproval } = await import("@/lib/magic/server/approvals");
  const { approveAndRun } = await import("@/lib/magic/server/approval-run");
  const { resumeSetup, cancelSetup } = await import("@/lib/magic/workflow/engine");
  const b = { accountId: acctB, userId: USER_B, supabase: createAdminClient(), plan: getMagicPlan("agency"), canWrite: true, via: "user" as const };
  assert.equal(await getApproval(b as never, approvalA).catch(() => null), null);
  await assert.rejects(approveAndRun(b as never, approvalA, "f"));
  await assert.rejects(resumeSetup(b as never, workflowA), /doesn't exist/);
  await assert.rejects(cancelSetup(b as never, workflowA), /doesn't exist/);
  assert.equal(sql(`select status from public.magic_approvals where id = '${approvalA}'`), "pending");
  assert.equal(sql(`select status from public.magic_workflows where id = '${workflowA}'`), "failed");
});
