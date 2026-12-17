// Stage 4 service-level e2e: lib/magic/server/vercel.ts + Vercel webhook route
// against the throwaway Postgres (through fake-postgrest) and an in-process
// fake Vercel API.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";

process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-role";
process.env.MAGIC_ENCRYPTION_KEY = randomBytes(32).toString("base64");
process.env.MAGIC_VERCEL_INTEGRATION_SLUG = "magic-setup";
process.env.MAGIC_VERCEL_CLIENT_ID = "oac_test";
process.env.MAGIC_VERCEL_CLIENT_SECRET = "vercel-client-secret";

const DB = process.env.MAGIC_TEST_DB_URL!;
const sql = (s: string) => execFileSync("psql", [DB, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-c", s]).toString().trim();

type Proj = { id: string; name: string; link: { type: string; repoId: number } };
type Dep = { uid: string; url: string; readyState: string; target: string; created: number; meta: Record<string, string>; inspectorUrl: string };
const v = {
  projects: new Map<string, Proj>(),
  deployments: [] as (Dep & { projectId: string })[],
  env: [] as unknown[],
  mints: 0,
  calls: [] as string[],
  githubAppInstalled: false,
  teamParams: new Set<string>(),
  autoDeployOnCreate: false,
  n: 1,
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.hostname !== "api.vercel.com") return realFetch(input, init);
  const method = (init?.method ?? "GET").toUpperCase();
  const path = url.pathname;
  v.calls.push(`${method} ${path}`);
  if (path === "/v2/oauth/access_token") {
    const b = init!.body as URLSearchParams;
    if (b.get("grant_type") === "client_credentials") {
      v.mints++;
      assert.match(String((init!.headers as Record<string, string>).Authorization), /^Basic /);
      if (b.get("installation_id") === "icfg_gone") return json(400, { error: "invalid_grant" });
      return json(200, { access_token: `vca_${v.mints}${"x".repeat(20)}`, token_type: "Bearer", expires_in: 3600, team_id: "team_1" });
    }
    return json(200, { access_token: "install_tok", installation_id: "icfg_erin", team_id: "team_1", user_id: "u1" });
  }
  if (url.searchParams.get("teamId")) v.teamParams.add(url.searchParams.get("teamId")!);
  const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : null;
  if (path === "/v2/teams/team_1") return json(200, { name: "Erin's Team", slug: "erin-team" });
  let m = /^\/v9\/projects\/([^/]+)$/.exec(path);
  if (m && method === "GET") {
    const key = decodeURIComponent(m[1]);
    const p = [...v.projects.values()].find((x) => x.id === key || x.name === key);
    if (!p) return json(404, { error: { code: "not_found", message: "Project not found" } });
    const ready = v.deployments.find((d) => d.projectId === p.id && d.target === "production" && d.readyState === "READY");
    return json(200, { ...p, targets: ready ? { production: { alias: [`${p.name}-erin-team.vercel.app`, `${p.name}.vercel.app`] } } : {} });
  }
  if (path === "/v11/projects" && method === "POST") {
    if (!v.githubAppInstalled) return json(400, { error: { code: "bad_request", message: "To link a GitHub repository, you need to install the GitHub integration first." } });
    assert.equal(body.gitRepository.type, "github");
    assert.equal(body.framework, "nextjs");
    const p: Proj = { id: `prj_${v.n++}`, name: body.name, link: { type: "github", repoId: 5000 } };
    v.projects.set(p.id, p);
    if (v.autoDeployOnCreate) v.deployments.push({ uid: `dpl_auto${v.n++}`, url: `${p.name}-auto.vercel.app`, readyState: "BUILDING", target: "production", created: Date.now(), meta: {}, inspectorUrl: "https://vercel.com/i", projectId: p.id });
    return json(200, p);
  }
  if (path === "/v6/deployments") {
    const pid = url.searchParams.get("projectId");
    if (![...v.projects.values()].some((p) => p.id === pid)) return json(404, { error: { code: "not_found", message: "nope" } });
    return json(200, { deployments: v.deployments.filter((d) => d.projectId === pid).slice().reverse() });
  }
  if (path === "/v13/deployments" && method === "POST") {
    assert.equal(body.target, "production");
    assert.equal(body.gitSource.type, "github");
    assert.equal(body.gitSource.repoId, "5000");
    const d = { uid: `dpl_${v.n++}`, url: `${body.name}-h${v.n}.vercel.app`, readyState: "QUEUED", target: "production", created: Date.now(), meta: { githubCommitMessage: "Start Sunny Salon with Magic Setup\n\nbody", githubCommitRef: body.gitSource.ref }, inspectorUrl: "https://vercel.com/erin-team/x/abc", projectId: body.project };
    v.deployments.push(d);
    return json(200, { ...d, id: d.uid });
  }
  m = /^\/v13\/deployments\/([^/]+)$/.exec(path);
  if (m) {
    const d = v.deployments.find((x) => x.uid === m![1]);
    return d ? json(200, { ...d, id: d.uid }) : json(404, { error: { code: "not_found", message: "no" } });
  }
  m = /^\/v3\/deployments\/([^/]+)\/events$/.exec(path);
  if (m) return json(200, [{ type: "command", payload: { text: "npm run build" } }, { type: "stderr", payload: { text: "Error: leaked key sk_live_" + "z".repeat(24) } }]);
  m = /^\/v10\/projects\/([^/]+)\/env$/.exec(path);
  if (m && method === "POST") {
    assert.equal(url.searchParams.get("upsert"), "true");
    v.env.push(...body);
    return json(200, { created: body });
  }
  if (m && method === "GET") return json(200, { envs: v.env.map((e) => ({ ...(e as object), value: "encrypted-blob" })) });
  return json(404, { error: { code: "not_found", message: `fake vercel: unhandled ${method} ${path}` } });
}) as typeof fetch;

const vs = await import("@/lib/magic/server/vercel");
const { createAdminClient } = await import("@/lib/supabase/admin");
const { MagicError } = await import("@/lib/magic/server/projects");
const { inferSetupPlan } = await import("@/lib/magic/requirements");
const webhook = await import("@/app/api/magic/webhooks/vercel/route");

const USER_A = "00000000-0000-0000-0000-00000000e4a1";
const USER_B = "00000000-0000-0000-0000-00000000e4b1";
let acctA = "", acctB = "", projectA = "", projectA2 = "";
const actor = (accountId: string, userId: string) => ({ accountId, userId, supabase: createAdminClient(), plan: {} as never, canWrite: true, via: "user" as const });

test("seed: account with a project + GitHub repo resource", () => {
  sql(`insert into auth.users (id, email) values ('${USER_A}', 'a4@e2e.test'), ('${USER_B}', 'b4@e2e.test') on conflict do nothing`);
  acctA = sql(`select public.magic_ensure_account('${USER_A}', 'A Co')`);
  acctB = sql(`select public.magic_ensure_account('${USER_B}', 'B Co')`);
  const plan = inferSetupPlan({ siteType: "business", needsAccounts: "no", needsEmail: "no", needsPayments: "no", hasDomain: "no" });
  const pj = JSON.stringify(plan).replace(/'/g, "''");
  projectA = sql(`insert into public.magic_projects (account_id, name, slug, status, setup_plan) values ('${acctA}', 'Sunny Salon', 'sunny-salon', 'planned', '${pj}'::jsonb) returning id`);
  projectA2 = sql(`insert into public.magic_projects (account_id, name, slug, status, setup_plan) values ('${acctA}', 'No Repo', 'no-repo', 'planned', '${pj}'::jsonb) returning id`);
  sql(`insert into public.magic_project_context (project_id, account_id) values ('${projectA}', '${acctA}')`);
  sql(`insert into public.magic_provider_resources (account_id, project_id, provider, resource_type, external_id, external_name, external_url, status, metadata)
       values ('${acctA}', '${projectA}', 'github', 'repository', '5000', 'erin/sunny-salon', 'https://github.com/erin/sunny-salon', 'active', '{"owner":"erin","name":"sunny-salon","default_branch":"main"}')`);
});

test("installation saved with team name; one installation can't join two workspaces", async () => {
  const inst = { installationId: "icfg_erin", teamId: "team_1", userId: "u1", accessToken: "install_tok" };
  const r = await vs.saveVercelInstallation({ accountId: acctA, userId: USER_A, installation: inst });
  assert.equal(r.name, "Erin's Team");
  assert.equal(sql(`select metadata->>'team_slug' from public.magic_provider_connections where id = '${r.connectionId}'`), "erin-team");
  assert.equal(sql(`select count(*) from public.magic_credentials where connection_id = '${r.connectionId}'`), "0", "install token is not kept");
  await assert.rejects(vs.saveVercelInstallation({ accountId: acctB, userId: USER_B, installation: inst }), (e: unknown) => e instanceof MagicError && /another Magic workspace/.test(e.message));
});

test("short-lived token is minted once and cached encrypted", async () => {
  v.mints = 0;
  const a = await vs.vercelAccessToken(acctA);
  const b = await vs.vercelAccessToken(acctA);
  assert.equal(v.mints, 1);
  assert.equal(a.token, b.token);
  assert.equal(a.teamId, "team_1");
  const ct = sql(`select ciphertext from public.magic_credentials where account_id = '${acctA}'`);
  assert.ok(!ct.includes("vca_"), "token encrypted at rest");
});

test("needs a repo; missing Vercel GitHub app gives the install link and leaves nothing behind", async () => {
  await assert.rejects(vs.createHostingProject(actor(acctA, USER_A), projectA2), (e: unknown) => e instanceof MagicError && /GitHub repository first/.test(e.message));
  await assert.rejects(vs.createHostingProject(actor(acctA, USER_A), projectA), (e: unknown) => e instanceof MagicError && /github\.com\/apps\/vercel\/installations\/new/.test(e.message));
  assert.equal(sql(`select count(*) from public.magic_provider_resources where project_id = '${projectA}' and provider = 'vercel'`), "0");
});

test("creates the project linked to the repo and starts ONE production deployment; retry is a no-op", async () => {
  v.githubAppInstalled = true;
  const h = await vs.createHostingProject(actor(acctA, USER_A), projectA);
  assert.equal(h.created, true);
  assert.equal(h.name, "sunny-salon");
  assert.equal(h.dashboardUrl, "https://vercel.com/erin-team/sunny-salon");
  assert.ok(v.teamParams.has("team_1"), "team installs send teamId");
  assert.equal(v.deployments.length, 1);
  assert.equal(sql(`select state || ':' || target from public.magic_deployments where project_id = '${projectA}'`), "queued:production");
  assert.match(sql(`select architecture->'hosting'->>'project' from public.magic_project_context where project_id = '${projectA}'`), /sunny-salon/);
  const before = v.calls.length;
  const again = await vs.createHostingProject(actor(acctA, USER_A), projectA);
  assert.equal(again.created, false);
  assert.ok(!v.calls.slice(before).some((c) => c.startsWith("POST")), "no writes on retry");
});

test("crash after Vercel created the project: retry adopts it, no duplicate project or deployment", async () => {
  // Simulate: resource stuck in 'creating', Vercel project exists linked to the same repo.
  sql(`update public.magic_provider_resources set status = 'creating', external_id = 'pending:sunny-salon' where project_id = '${projectA}' and provider = 'vercel'`);
  const projects = v.projects.size, deps = v.deployments.length;
  const h = await vs.createHostingProject(actor(acctA, USER_A), projectA);
  assert.equal(h.created, false);
  assert.equal(v.projects.size, projects);
  assert.equal(v.deployments.length, deps, "existing deployment found, none added");
  assert.equal(sql(`select status || ':' || external_id from public.magic_provider_resources where project_id = '${projectA}' and provider = 'vercel'`), `active:${[...v.projects.values()][0].id}`);
});

test("deploy doesn't stack while one is in progress", async () => {
  const d1 = await vs.deployLatest(actor(acctA, USER_A), projectA);
  assert.equal(d1.id, v.deployments[0].uid, "returns the in-progress deployment");
  assert.equal(v.deployments.length, 1);
  v.deployments[0].readyState = "READY";
  const d2 = await vs.deployLatest(actor(acctA, USER_A), projectA);
  assert.notEqual(d2.id, d1.id);
  assert.equal(v.deployments.length, 2);
});

test("live view records deployments and the live .vercel.app address; project goes live", async () => {
  const h = await vs.getProjectHosting(actor(acctA, USER_A), projectA, { live: true });
  assert.equal(h?.liveUrl, "https://sunny-salon.vercel.app");
  assert.equal(sql(`select live_url || '|' || status || '|' || domain_workflow from public.magic_projects where id = '${projectA}'`), "https://sunny-salon.vercel.app|active|vercel_url");
  assert.equal(sql(`select count(*) from public.magic_deployments where project_id = '${projectA}'`), "2");
  assert.equal(sql(`select count(*) from public.magic_operation_logs where project_id = '${projectA}' and action = 'vercel.live'`), "1");
});

test("build logs are redacted and limited to this project's deployments", async () => {
  const r = await vs.getBuildLogs(actor(acctA, USER_A), projectA);
  assert.ok(r.lines.length === 2 && !r.lines.join("").includes("z".repeat(24)));
  await assert.rejects(vs.getBuildLogs(actor(acctA, USER_A), projectA, "dpl_someone_else"), (e: unknown) => e instanceof MagicError && e.code === "not_found");
});

test("env vars: values go to Vercel only; Magic records names", async () => {
  const r = await vs.setProjectEnv(actor(acctA, USER_A), projectA, [{ key: "SECRET_THING", value: "super-secret-value", targets: ["production", "preview"], secret: true, source: "test" }]);
  assert.deepEqual(r.configured, ["SECRET_THING"]);
  assert.equal((v.env[0] as { type: string }).type, "sensitive");
  assert.equal(sql(`select count(*) from public.magic_environment_variables where project_id = '${projectA}' and name = 'SECRET_THING'`), "2");
  assert.ok(!sql(`select coalesce(string_agg(details::text || summary, ''), '') from public.magic_operation_logs where project_id = '${projectA}'`).includes("super-secret-value"));
  await assert.rejects(vs.setProjectEnv(actor(acctA, USER_A), projectA, [{ key: "NEXT_PUBLIC_KEY", value: "x", targets: ["production"], secret: true, source: "t" }]), MagicError);
  const names = await vs.listProjectEnvNames(actor(acctA, USER_A), projectA);
  assert.deepEqual(names.map((n) => n.key), ["SECRET_THING"]);
  assert.ok(!JSON.stringify(names).includes("encrypted-blob"), "values never returned");
});

test("another tenant gets 'not found' everywhere", async () => {
  const b = actor(acctB, USER_B);
  for (const fn of [() => vs.getProjectHosting(b, projectA), () => vs.createHostingProject(b, projectA), () => vs.deployLatest(b, projectA), () => vs.getBuildLogs(b, projectA), () => vs.detachHosting(b, projectA)]) {
    await assert.rejects(fn(), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  }
});

async function deliver(payload: Record<string, unknown>, secret = "vercel-client-secret") {
  const raw = JSON.stringify(payload);
  const res = await webhook.POST(
    new Request("http://localhost/api/magic/webhooks/vercel", { method: "POST", headers: { "x-vercel-signature": createHmac("sha1", secret).update(raw).digest("hex") }, body: raw })
  );
  return { status: res.status, body: await res.json() };
}

test("webhooks: signature, dedupe, out-of-order safety, untracked projects ignored, removal", async () => {
  const prj = [...v.projects.values()][0].id;
  assert.equal((await deliver({ id: "e1", type: "deployment.succeeded", payload: { project: { id: prj }, deployment: { id: "dpl_hook1" } } }, "wrong")).status, 401);
  const ok = await deliver({ id: "e2", type: "deployment.succeeded", createdAt: Date.now(), payload: { project: { id: prj }, target: "production", deployment: { id: "dpl_hook1", url: "sunny-hook.vercel.app", meta: { githubCommitMessage: "Fix typo" } } } });
  assert.equal(ok.body.status, "processed");
  assert.equal(sql(`select state from public.magic_deployments where provider_deployment_id = 'dpl_hook1'`), "ready");
  assert.equal((await deliver({ id: "e2", type: "deployment.error", payload: { project: { id: prj }, deployment: { id: "dpl_hook1" } } })).body.duplicate, true);
  await deliver({ id: "e3", type: "deployment.created", payload: { project: { id: prj }, deployment: { id: "dpl_hook1" } } });
  assert.equal(sql(`select state from public.magic_deployments where provider_deployment_id = 'dpl_hook1'`), "ready", "late 'created' doesn't undo 'ready'");
  assert.equal((await deliver({ id: "e4", type: "deployment.created", payload: { project: { id: "prj_not_ours" }, deployment: { id: "dpl_x" } } })).body.status, "ignored");
  assert.equal(sql(`select count(*) from public.magic_deployments where provider_deployment_id = 'dpl_x'`), "0");

  await deliver({ id: "e5", type: "integration-configuration.removed", payload: { configuration: { id: "icfg_erin" } } });
  assert.equal(sql(`select status from public.magic_provider_connections where external_account_id = 'icfg_erin' and account_id = '${acctA}'`), "revoked");
  assert.equal(sql(`select count(*) from public.magic_credentials where account_id = '${acctA}'`), "0");
  await assert.rejects(vs.vercelAccessToken(acctA), (e: unknown) => e instanceof MagicError && /isn.t connected/.test(e.message));
});

test("a removed installation is detected on mint and marked expired", async () => {
  const id = sql(`insert into public.magic_provider_connections (account_id, provider, status, external_account_id, external_account_name, metadata) values ('${acctB}', 'vercel', 'connected', 'icfg_gone', 'Gone', '{}') returning id`);
  await assert.rejects(vs.vercelAccessToken(acctB), (e: unknown) => e instanceof MagicError && /stopped working/.test(e.message));
  assert.equal(sql(`select status from public.magic_provider_connections where id = '${id}'`), "expired");
});

test("disconnect keeps the website: no Vercel call, tokens deleted", async () => {
  const conn = await vs.saveVercelInstallation({ accountId: acctA, userId: USER_A, installation: { installationId: "icfg_erin", teamId: "team_1", userId: "u1", accessToken: "install_tok" } });
  await vs.vercelAccessToken(acctA);
  const before = v.calls.length;
  assert.equal(await vs.disconnectVercel(acctA, USER_A, conn.connectionId), true);
  assert.equal(v.calls.length, before, "nothing uninstalled on Vercel");
  assert.equal(sql(`select count(*) from public.magic_credentials where account_id = '${acctA}'`), "0");
  assert.equal(v.projects.size, 1);
});
