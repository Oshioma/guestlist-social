// Stage 3 service-level e2e: lib/magic/server/github.ts + webhook route
// against the throwaway Postgres (through fake-postgrest) and an in-process
// fake GitHub. Proves: encrypted token storage, installation sync, repo
// creation + single starter commit, idempotent retry after a crash, name
// conflicts, tenant isolation, single-flight token refresh, webhook
// signature/dedupe/downgrades, and disconnect.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";

process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:54321";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake-service-role";
process.env.MAGIC_ENCRYPTION_KEY = randomBytes(32).toString("base64");
process.env.MAGIC_GITHUB_APP_SLUG = "magic-setup";
process.env.MAGIC_GITHUB_CLIENT_ID = "Iv1.test";
process.env.MAGIC_GITHUB_CLIENT_SECRET = "client-secret";
process.env.MAGIC_GITHUB_WEBHOOK_SECRET = "whsec-test";

const DB = process.env.MAGIC_TEST_DB_URL!;
const sql = (s: string) => execFileSync("psql", [DB, "-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-c", s]).toString().trim();

// ── Fake GitHub ─────────────────────────────────────────────────────────────
type Repo = { id: number; name: string; full_name: string; html_url: string; default_branch: string; private: boolean; owner: { login: string; type: string }; permissions: { push: boolean } };
const gh = {
  repos: new Map<string, Repo>(),
  refs: new Map<string, string>(),
  commits: new Map<string, { message: string; parents: string[]; tree: string }>(),
  trees: new Map<string, number>(),
  calls: [] as string[],
  refreshes: 0,
  revokes: 0,
  refFailFirst: new Set<string>(),
  failPatchOnce: false,
  badRefresh: false,
  nextId: 5000,
};
const json = (status: number, body: unknown) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.hostname !== "api.github.com" && url.hostname !== "github.com") return realFetch(input, init);
  const method = (init?.method ?? "GET").toUpperCase();
  const path = url.pathname;
  gh.calls.push(`${method} ${path}`);
  const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) : null;

  if (url.hostname === "github.com" && path === "/login/oauth/access_token") {
    const p = init!.body as URLSearchParams;
    if (p.get("grant_type") === "refresh_token") {
      gh.refreshes++;
      await new Promise((r) => setTimeout(r, 300));
      if (gh.badRefresh) return json(200, { error: "bad_refresh_token", error_description: "expired" });
    }
    return json(200, { access_token: `ghu_${randomBytes(18).toString("hex")}`, refresh_token: `ghr_${randomBytes(30).toString("hex")}`, expires_in: 28800, refresh_token_expires_in: 15811200 });
  }
  if (path.startsWith("/applications/")) { gh.revokes++; return new Response(null, { status: 204 }); }
  if (path === "/user") return json(200, { id: 101, login: "erin" });
  if (path === "/user/installations") {
    return json(200, { installations: [
      { id: 9001, app_slug: "magic-setup", account: { login: "erin", id: 101, type: "User" }, target_type: "User", repository_selection: "selected", suspended_at: null },
      { id: 777, app_slug: "someone-elses-app", account: { login: "erin", id: 101, type: "User" }, target_type: "User", repository_selection: "all", suspended_at: null },
    ] });
  }
  if (method === "POST" && path === "/user/repos") {
    const full = `erin/${body.name}`;
    if (gh.repos.has(full)) return json(422, { message: "Repository creation failed.", errors: [{ message: "name already exists on this account" }] });
    assert.equal(body.private, true);
    assert.equal(body.auto_init, true);
    const repo: Repo = { id: gh.nextId++, name: body.name, full_name: full, html_url: `https://github.com/${full}`, default_branch: "main", private: true, owner: { login: "erin", type: "User" }, permissions: { push: true } };
    gh.repos.set(full, repo);
    const init = `init${repo.id}`.padEnd(40, "0");
    gh.commits.set(init, { message: "Initial commit", parents: [], tree: "t0" });
    gh.refs.set(full, init);
    gh.refFailFirst.add(full);
    return json(201, repo);
  }
  let m = /^\/repositories\/(\d+)$/.exec(path);
  if (m) { const r = [...gh.repos.values()].find((x) => String(x.id) === m![1]); return r ? json(200, r) : json(404, { message: "Not Found" }); }
  m = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(path);
  if (m) {
    const full = `${m[1]}/${m[2]}`;
    const rest = m[3] ?? "";
    const repo = gh.repos.get(full);
    if (!repo) return json(404, { message: "Not Found" });
    if (!rest && method === "GET") return json(200, repo);
    if (rest === "/git/ref/heads/main") {
      if (gh.refFailFirst.delete(full)) return json(409, { message: "Git Repository is empty." });
      return json(200, { object: { sha: gh.refs.get(full) } });
    }
    let c = /^\/git\/commits\/([0-9a-z]+)$/.exec(rest);
    if (c && method === "GET") return json(200, { sha: c[1], message: gh.commits.get(c[1])!.message });
    if (rest === "/git/trees" && method === "POST") {
      assert.equal(body.base_tree, undefined);
      const sha = `tree${gh.trees.size}`.padEnd(40, "0");
      gh.trees.set(sha, body.tree.length);
      return json(201, { sha });
    }
    if (rest === "/git/commits" && method === "POST") {
      const sha = `c${gh.commits.size}`.padEnd(40, "0");
      gh.commits.set(sha, { message: body.message, parents: body.parents, tree: body.tree });
      return json(201, { sha });
    }
    if (rest === "/git/refs/heads/main" && method === "PATCH") {
      if (gh.failPatchOnce) { gh.failPatchOnce = false; return json(502, { message: "Bad gateway" }); }
      assert.equal(body.force, false);
      gh.refs.set(full, body.sha);
      return json(200, { object: { sha: body.sha } });
    }
    if (rest.startsWith("/commits")) {
      const sha = gh.refs.get(full)!;
      return json(200, [{ sha, html_url: `${repo.html_url}/commit/${sha}`, commit: { message: gh.commits.get(sha)!.message, author: { name: "Magic", date: "2026-12-07T00:00:00Z" } } }]);
    }
  }
  return json(404, { message: `fake github: unhandled ${method} ${path}` });
}) as typeof fetch;

// Imports AFTER env + fetch are set up.
const gs = await import("@/lib/magic/server/github");
const { createAdminClient } = await import("@/lib/supabase/admin");
const { MagicError } = await import("@/lib/magic/server/projects");
const { inferSetupPlan } = await import("@/lib/magic/requirements");
const webhook = await import("@/app/api/magic/webhooks/github/route");

const USER_A = "00000000-0000-0000-0000-00000000e3a1";
const USER_B = "00000000-0000-0000-0000-00000000e3b1";
let acctA = "", acctB = "";
const projects: string[] = [];
const actor = (accountId: string, userId: string) => ({ accountId, userId, supabase: createAdminClient(), plan: {} as never, canWrite: true, via: "user" as const });

test("seed", () => {
  sql(`insert into auth.users (id, email) values ('${USER_A}', 'a3@e2e.test'), ('${USER_B}', 'b3@e2e.test') on conflict do nothing`);
  acctA = sql(`select public.magic_ensure_account('${USER_A}', 'A Co')`);
  acctB = sql(`select public.magic_ensure_account('${USER_B}', 'B Co')`);
  const plan = inferSetupPlan({ siteType: "booking", needsAccounts: "yes", needsEmail: "no", needsPayments: "no", hasDomain: "no" });
  for (const [name, slug] of [["Sunny Salon", "sunny-salon"], ["Crashy", "crashy"], ["Dupe", "sunny-salon-2"]]) {
    const id = sql(`insert into public.magic_projects (account_id, name, slug, site_type, status, setup_plan) values ('${acctA}', '${name}', '${slug}', 'booking', 'planned', '${JSON.stringify(plan).replace(/'/g, "''")}'::jsonb) returning id`);
    projects.push(id);
    sql(`insert into public.magic_project_context (project_id, account_id) values ('${id}', '${acctA}') on conflict do nothing`);
  }
});

test("authorisation is stored encrypted; installations sync only Magic's app", async () => {
  const tokens = { accessToken: "ghu_" + "a".repeat(36), refreshToken: "ghr_" + "b".repeat(76), accessExpiresAt: new Date(Date.now() + 8 * 3600_000), refreshExpiresAt: new Date(Date.now() + 180 * 86400_000) };
  const { login } = await gs.saveGithubAuthorisation({ accountId: acctA, userId: USER_A, tokens });
  assert.equal(login, "erin");
  const stored = sql(`select string_agg(ciphertext, '|') from public.magic_credentials where account_id = '${acctA}'`);
  assert.ok(stored.length > 0 && !stored.includes("aaaa") && !stored.includes("ghu_"), "tokens must be encrypted at rest");
  const installs = await gs.syncInstallations(acctA);
  assert.deepEqual(installs.map((i) => i.external_id), ["9001"]);
  // Re-authorising updates, never duplicates, the connection.
  await gs.saveGithubAuthorisation({ accountId: acctA, userId: USER_A, tokens });
  assert.equal(sql(`select count(*) from public.magic_provider_connections where account_id = '${acctA}' and provider = 'github'`), "1");
});

test("creates a private repo with ONE starter commit; second call is a no-op", async () => {
  const a = actor(acctA, USER_A);
  const r = await gs.createProjectRepository(a, projects[0]);
  assert.equal(r.created, true);
  assert.equal(r.fullName, "erin/sunny-salon");
  const head = gh.refs.get("erin/sunny-salon")!;
  const commit = gh.commits.get(head)!;
  assert.match(commit.message, new RegExp(`Magic-Setup-Project: ${projects[0]}`));
  assert.equal(commit.parents.length, 1, "starter commit builds on GitHub's initial commit");
  assert.equal(gh.trees.get(commit.tree), 20, "all starter files in one tree");
  assert.equal(sql(`select status || ':' || (metadata->>'starter_commit_sha') from public.magic_provider_resources where project_id = '${projects[0]}'`), `active:${head}`);
  assert.match(sql(`select architecture->'repository'->>'fullName' from public.magic_project_context where project_id = '${projects[0]}'`), /erin\/sunny-salon/);

  const before = gh.calls.length;
  const again = await gs.createProjectRepository(a, projects[0]);
  assert.equal(again.created, false);
  assert.ok(!gh.calls.slice(before).some((c) => c.startsWith("POST")), "no writes on retry");
  assert.equal(sql(`select count(*) from public.magic_operation_logs where account_id = '${acctA}' and action = 'github.repository_created'`), "1");
});

test("crash between commit and ref update: retry adopts the repo, no duplicate", async () => {
  const a = actor(acctA, USER_A);
  gh.failPatchOnce = true;
  await assert.rejects(gs.createProjectRepository(a, projects[1]), MagicError);
  assert.equal(sql(`select status from public.magic_provider_resources where project_id = '${projects[1]}'`), "creating");
  const reposBefore = gh.repos.size;
  const r = await gs.createProjectRepository(a, projects[1]);
  assert.equal(gh.repos.size, reposBefore, "no second repository");
  assert.equal(r.created, false);
  assert.equal(r.fullName, "erin/crashy");
  const head = gh.commits.get(gh.refs.get("erin/crashy")!)!;
  assert.match(head.message, /Magic-Setup-Project/);
  assert.equal(gh.commits.get(head.parents[0])!.message, "Initial commit", "exactly one starter commit on top of init");
  // A third call sees the trailer and pushes nothing.
  const before = gh.calls.length;
  await gs.createProjectRepository(a, projects[1]);
  assert.ok(!gh.calls.slice(before).some((c) => c.startsWith("POST") || c.startsWith("PATCH")));
});

test("name conflict is a clear error and leaves no half-made record", async () => {
  await assert.rejects(gs.createProjectRepository(actor(acctA, USER_A), projects[2], { name: "sunny-salon" }), (e: unknown) => e instanceof MagicError && /already exists/.test(e.message));
  assert.equal(sql(`select count(*) from public.magic_provider_resources where project_id = '${projects[2]}'`), "0");
  await assert.rejects(gs.createProjectRepository(actor(acctA, USER_A), projects[2], { owner: "someone-else" }), (e: unknown) => e instanceof MagicError && /isn.t installed/.test(e.message));
});

test("another tenant can't see or act on the project", async () => {
  const b = actor(acctB, USER_B);
  await assert.rejects(gs.getProjectRepository(b, projects[0]), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  await assert.rejects(gs.createProjectRepository(b, projects[0]), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  await assert.rejects(gs.detachRepository(b, projects[0]), (e: unknown) => e instanceof MagicError && e.code === "not_found");
  assert.equal(await gs.getGithubConnection(acctB), null);
});

test("live repository view lists recent commits", async () => {
  const r = await gs.getProjectRepository(actor(acctA, USER_A), projects[0], { live: true });
  assert.equal(r?.recentCommits?.length, 1);
  assert.match(r!.recentCommits![0].message, /Start Sunny Salon/);
});

test("expiring token: concurrent callers trigger exactly ONE refresh", async () => {
  const conn = (await gs.getGithubConnection(acctA))!;
  sql(`update public.magic_credentials set expires_at = now() - interval '1 minute' where connection_id = '${conn.id}' and kind = 'access_token'`);
  gh.refreshes = 0;
  const results = await Promise.all([gs.githubAccessToken(acctA), gs.githubAccessToken(acctA), gs.githubAccessToken(acctA)]);
  assert.equal(gh.refreshes, 1);
  assert.equal(new Set(results.map((r) => r.token)).size, 1, "all callers get the refreshed token");
  assert.equal(sql(`select refresh_lock_until is null from public.magic_provider_connections where id = '${conn.id}'`), "t");
});

test("revoked refresh token marks the connection expired", async () => {
  const conn = (await gs.getGithubConnection(acctA))!;
  sql(`update public.magic_credentials set expires_at = now() - interval '1 minute' where connection_id = '${conn.id}' and kind = 'access_token'`);
  gh.badRefresh = true;
  await assert.rejects(gs.githubAccessToken(acctA), (e: unknown) => e instanceof MagicError && /expired/.test(e.message));
  gh.badRefresh = false;
  assert.equal(sql(`select status from public.magic_provider_connections where id = '${conn.id}'`), "expired");
  // Reconnect for the remaining tests.
  await gs.saveGithubAuthorisation({ accountId: acctA, userId: USER_A, tokens: { accessToken: "ghu_" + "c".repeat(36), refreshToken: "ghr_" + "d".repeat(76), accessExpiresAt: new Date(Date.now() + 3600_000), refreshExpiresAt: null } });
});

async function deliver(event: string, payload: unknown, opts: { id?: string; secret?: string } = {}) {
  const raw = JSON.stringify(payload);
  const sig = "sha256=" + createHmac("sha256", opts.secret ?? "whsec-test").update(raw).digest("hex");
  const req = new Request("http://localhost/api/magic/webhooks/github", {
    method: "POST",
    headers: { "x-hub-signature-256": sig, "x-github-event": event, "x-github-delivery": opts.id ?? randomBytes(8).toString("hex"), "content-type": "application/json" },
    body: raw,
  });
  const res = await webhook.POST(req);
  return { status: res.status, body: await res.json() };
}

test("webhooks: signature, dedupe, downgrades only", async () => {
  assert.equal((await deliver("installation", { action: "deleted", installation: { id: 9001 } }, { secret: "wrong" })).status, 401);
  assert.equal(sql(`select status from public.magic_provider_installations where external_id = '9001'`), "active");

  const repoId = sql(`select external_id from public.magic_provider_resources where project_id = '${projects[0]}'`);
  const r1 = await deliver("repository", { action: "renamed", repository: { id: Number(repoId), full_name: "erin/sunny-salon-site", html_url: "https://github.com/erin/sunny-salon-site" } }, { id: "dup-1" });
  assert.equal(r1.body.status, "processed");
  assert.equal(sql(`select external_name from public.magic_provider_resources where project_id = '${projects[0]}'`), "erin/sunny-salon-site");
  const r2 = await deliver("repository", { action: "renamed", repository: { id: Number(repoId), full_name: "x/y", html_url: "https://github.com/x/y" } }, { id: "dup-1" });
  assert.equal(r2.body.duplicate, true);
  assert.equal(sql(`select external_name from public.magic_provider_resources where project_id = '${projects[0]}'`), "erin/sunny-salon-site");

  await deliver("push", { ref: "refs/heads/main", after: "f".repeat(40), repository: { id: Number(repoId), default_branch: "main", full_name: "erin/sunny-salon-site", html_url: "" } });
  assert.equal(sql(`select metadata->'last_push'->>'sha' from public.magic_provider_resources where project_id = '${projects[0]}'`), "f".repeat(40));

  await deliver("installation", { action: "suspend", installation: { id: 9001 } });
  assert.equal(sql(`select status from public.magic_provider_installations where external_id = '9001'`), "suspended");
  await deliver("installation", { action: "unsuspend", installation: { id: 9001 } });
  assert.equal(sql(`select status from public.magic_provider_installations where external_id = '9001'`), "active");

  await deliver("repository", { action: "deleted", repository: { id: Number(repoId), full_name: "erin/sunny-salon-site", html_url: "" } });
  assert.equal(sql(`select status || ':' || (metadata->>'problem') from public.magic_provider_resources where project_id = '${projects[0]}'`), "error:This repository was deleted on GitHub.");

  await deliver("github_app_authorization", { action: "revoked", sender: { id: 101, login: "erin" } });
  assert.equal(sql(`select status from public.magic_provider_connections where account_id = '${acctA}' and provider = 'github'`), "revoked");
  assert.equal(sql(`select count(*) from public.magic_credentials where account_id = '${acctA}'`), "0");
  assert.ok(Number(sql(`select count(*) from public.magic_webhook_events where provider = 'github'`)) >= 6);
});

test("detach is Magic-only; disconnect revokes and deletes tokens", async () => {
  await gs.saveGithubAuthorisation({ accountId: acctA, userId: USER_A, tokens: { accessToken: "ghu_" + "e".repeat(36), refreshToken: null, accessExpiresAt: null, refreshExpiresAt: null } });
  const callsBefore = gh.calls.length;
  await gs.detachRepository(actor(acctA, USER_A), projects[1]);
  assert.equal(sql(`select status from public.magic_provider_resources where project_id = '${projects[1]}'`), "detached");
  assert.ok(gh.repos.has("erin/crashy") && gh.calls.length === callsBefore, "nothing sent to GitHub");

  gh.revokes = 0;
  assert.equal(await gs.disconnectGithub(acctA, USER_A), true);
  assert.equal(gh.revokes, 1);
  assert.equal(sql(`select count(*) from public.magic_credentials where account_id = '${acctA}'`), "0");
  assert.equal(sql(`select count(*) from public.magic_provider_installations where account_id = '${acctA}'`), "0");
  await assert.rejects(gs.githubAccessToken(acctA), (e: unknown) => e instanceof MagicError && /isn.t connected/.test(e.message));
});
