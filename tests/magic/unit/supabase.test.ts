import { test } from "node:test";
import assert from "node:assert/strict";
import { classifySupabaseError, supabaseRequest, SupabaseApiError } from "@/lib/magic/providers/supabase/api";
import { supabaseAuthorizeUrl, parseSupabaseToken, exchangeSupabaseCode, refreshSupabaseToken, SupabaseOAuthError } from "@/lib/magic/providers/supabase/oauth";
import {
  mapProjectStatus,
  pickPublishableKey,
  supabaseProjectName,
  generateDbPassword,
  costNotesFor,
  parseSchemaRows,
  assessSchema,
  apiUrlFor,
} from "@/lib/magic/server/supabase";
import { reviewSql, splitStatements } from "@/lib/magic/sql-safety";
import { baselineMigrations } from "@/lib/magic/templates/supabase-baseline";
import { planFingerprint } from "@/lib/magic/server/approvals";
import { MAGIC_TOOLS, MAGIC_MCP_LIVE_STAGE } from "@/lib/magic/mcp/catalog";
import { IMPLEMENTED_TOOL_NAMES, liveTools } from "@/lib/magic/mcp/tools";
import type { SetupPlan } from "@/lib/magic/requirements";

const cfg = { clientId: "cid", clientSecret: "csecret" };

test("authorize URL: fixed host, code flow, PKCE S256, no deprecated scope", () => {
  const u = new URL(supabaseAuthorizeUrl(cfg, { redirectUri: "https://x.test/api/magic/oauth/supabase/callback", state: "s".repeat(43), codeChallenge: "c".repeat(43) }));
  assert.equal(u.origin + u.pathname, "https://api.supabase.com/v1/oauth/authorize");
  assert.equal(u.searchParams.get("response_type"), "code");
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.equal(u.searchParams.get("client_id"), "cid");
  assert.equal(u.searchParams.get("scope"), null);
});

test("token parsing: errors, missing token, nonsense expires_in falls back, project_refs filtered", () => {
  assert.throws(() => parseSupabaseToken({ error: "invalid_grant" }), SupabaseOAuthError);
  assert.throws(() => parseSupabaseToken({}), SupabaseOAuthError);
  const now = 1_000_000;
  const t = parseSupabaseToken({ access_token: "a", refresh_token: "r", expires_in: 3600, project_refs: ["abcdefghijklmnopqrst", "bad"] }, now);
  assert.equal(t.accessExpiresAt.getTime(), now + 3600_000);
  assert.deepEqual(t.projectRefs, ["abcdefghijklmnopqrst"]);
  // The docs' placeholder value is a huge negative number: never trust it.
  const n = parseSupabaseToken({ access_token: "a", expires_in: -9007199254740991, project_refs: null }, now);
  assert.equal(n.accessExpiresAt.getTime(), now + 50 * 60_000);
  assert.equal(n.projectRefs, null);
  assert.equal(n.refreshToken, null);
});

test("code exchange: Basic client auth, form body with PKCE verifier; retries once with body credentials on invalid_client", async () => {
  const calls: { auth: string | null; body: URLSearchParams }[] = [];
  const fake = (async (_url: string, init: RequestInit) => {
    const body = new URLSearchParams(String(init.body));
    const auth = new Headers(init.headers).get("authorization");
    calls.push({ auth, body });
    if (auth) return new Response(JSON.stringify({ error: "invalid_client" }), { status: 401 });
    return new Response(JSON.stringify({ access_token: "tok", refresh_token: "ref", expires_in: 3600 }), { status: 200 });
  }) as typeof fetch;
  const t = await exchangeSupabaseCode(cfg, { code: "c1", redirectUri: "https://x.test/cb", codeVerifier: "v1" }, fake);
  assert.equal(t.accessToken, "tok");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].auth, `Basic ${Buffer.from("cid:csecret").toString("base64")}`);
  assert.equal(calls[0].body.get("client_secret"), null);
  assert.equal(calls[0].body.get("code_verifier"), "v1");
  assert.equal(calls[0].body.get("grant_type"), "authorization_code");
  assert.equal(calls[1].body.get("client_secret"), "csecret");
});

test("refresh: invalid_grant is not retried; network failure is 'unavailable'", async () => {
  let n = 0;
  const denied = (async () => {
    n++;
    return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
  }) as unknown as typeof fetch;
  await assert.rejects(refreshSupabaseToken(cfg, "r", denied), (e: unknown) => e instanceof SupabaseOAuthError && e.code === "invalid_grant");
  assert.equal(n, 1);
  const down = (async () => {
    throw new Error("ECONNRESET");
  }) as unknown as typeof fetch;
  await assert.rejects(refreshSupabaseToken(cfg, "r", down), (e: unknown) => e instanceof SupabaseOAuthError && e.code === "unavailable");
});

test("classifySupabaseError: statuses, free-plan limit wording, rate-limit reset", () => {
  const h = (o: Record<string, string> = {}) => new Headers(o);
  assert.equal(classifySupabaseError(401, h(), "").kind, "unauthorised");
  assert.equal(classifySupabaseError(402, h(), "").kind, "quota");
  assert.equal(classifySupabaseError(400, h(), "The following organization members have reached their maximum limits for the number of active free projects").kind, "quota");
  assert.equal(classifySupabaseError(400, h(), "name is required").kind, "validation");
  assert.equal(classifySupabaseError(503, h(), "").kind, "unavailable");
  const rl = classifySupabaseError(429, h({ "x-ratelimit-reset": "30" }), "");
  assert.equal(rl.kind, "rate_limited");
  assert.equal(rl.retryAfterMs, 30_000);
});

test("supabaseRequest: only /v1 paths on api.supabase.com; writes never retried; errors redacted", async () => {
  await assert.rejects(supabaseRequest("t", "GET", "https://evil.test/v1/x"), /\/v1\//);
  await assert.rejects(supabaseRequest("t", "GET", "/v2/x"), /\/v1\//);
  let n = 0;
  const flaky = (async () => {
    n++;
    // Token-shaped test value assembled at runtime so secret scanners don't flag a literal.
    return new Response(JSON.stringify({ message: "boom " + ["sbp", "0".repeat(40)].join("_") }), { status: 500 });
  }) as unknown as typeof fetch;
  await assert.rejects(supabaseRequest("t", "POST", "/v1/projects", { body: {}, fetchImpl: flaky }), (e: unknown) => e instanceof SupabaseApiError && e.kind === "unavailable");
  assert.equal(n, 1);
  let seen = "";
  const ok = (async (url: string, init: RequestInit) => {
    seen = url;
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer t");
    assert.equal(init.redirect, "error");
    return new Response("[]", { status: 200 });
  }) as unknown as typeof fetch;
  await supabaseRequest("t", "GET", "/v1/organizations", { fetchImpl: ok });
  assert.equal(seen, "https://api.supabase.com/v1/organizations");
});

test("project status mapping, names, passwords, URLs", () => {
  assert.equal(mapProjectStatus("ACTIVE_HEALTHY"), "ready");
  assert.equal(mapProjectStatus("COMING_UP"), "provisioning");
  assert.equal(mapProjectStatus("INIT_FAILED"), "error");
  assert.equal(mapProjectStatus("INACTIVE"), "paused");
  assert.equal(mapProjectStatus(undefined), "unknown");
  assert.equal(supabaseProjectName("Bob's Bakery!!"), "bob-s-bakery");
  assert.equal(supabaseProjectName("---"), "magic-website");
  assert.ok(supabaseProjectName("x".repeat(100)).length <= 40);
  const p1 = generateDbPassword();
  assert.ok(p1.length >= 30 && /[A-Z]/.test(p1) && /[a-z]/.test(p1) && /[0-9]/.test(p1));
  assert.notEqual(p1, generateDbPassword());
  assert.equal(apiUrlFor("abcdefghijklmnopqrst"), "https://abcdefghijklmnopqrst.supabase.co");
});

test("pickPublishableKey never returns a secret or service_role key", () => {
  assert.equal(pickPublishableKey([{ type: "secret", api_key: "sb_secret_x" }, { type: "publishable", api_key: "sb_publishable_y" }]), "sb_publishable_y");
  assert.equal(pickPublishableKey([{ type: "legacy", name: "service_role", api_key: "eyJ.service" }, { type: "legacy", name: "anon", api_key: "eyJ.anon" }]), "eyJ.anon");
  assert.equal(pickPublishableKey([{ type: "secret", api_key: "sb_secret_x" }, { type: "legacy", name: "service_role", api_key: "eyJ.s" }]), null);
  assert.equal(pickPublishableKey([{ type: "publishable", api_key: null }]), null);
  assert.equal(pickPublishableKey(null), null);
});

test("cost notes: free vs paid vs unknown plan", () => {
  assert.equal(costNotesFor("free").free, true);
  const pro = costNotesFor("pro");
  assert.equal(pro.free, false);
  assert.match(pro.notes.join(" "), /Pro plan/);
  assert.equal(costNotesFor(null).free, false);
});

test("SQL review flags destructive and insecure statements, ignores comments and strings", () => {
  const safe = reviewSql("create table if not exists public.notes (id uuid primary key); alter table public.notes enable row level security;");
  assert.equal(safe.destructive, false);
  assert.deepEqual(safe.createsTablesWithoutRls, []);
  const noRls = reviewSql("create table bookings (id int);");
  assert.equal(noRls.destructive, true);
  assert.deepEqual(noRls.createsTablesWithoutRls, ["bookings"]);
  assert.equal(reviewSql("drop table bookings;").destructive, true);
  assert.equal(reviewSql("truncate bookings;").destructive, true);
  assert.equal(reviewSql("delete from bookings;").destructive, true);
  assert.equal(reviewSql("delete from bookings where id = 1;").destructive, false);
  assert.equal(reviewSql("alter table bookings disable row level security;").destructive, true);
  assert.equal(reviewSql("alter table bookings drop column notes;").destructive, true);
  // Keywords in comments, strings and function bodies don't count.
  const quoted = reviewSql("-- drop table x;\ninsert into notes(body) values ('drop table notes; truncate x');");
  assert.equal(quoted.destructive, false);
  assert.equal(splitStatements("select 1; select 'a;b'; -- c;\n").length, 2);
});

test("baseline migration: profiles with RLS and own-row policies, passes its own review", () => {
  const plan = { features: { auth: true, database: true, email: false, payments: false } } as SetupPlan;
  const migs = baselineMigrations(plan);
  assert.equal(migs.length, 1);
  const r = reviewSql(migs[0].sql);
  assert.equal(r.destructive, false, JSON.stringify(r.findings));
  assert.match(migs[0].sql, /enable row level security/);
  assert.match(migs[0].sql, /set search_path = ''/);
  assert.deepEqual(baselineMigrations({ features: { auth: false, database: false, email: false, payments: false } } as SetupPlan), []);
});

test("schema parsing and security assessment", () => {
  const rows = [
    { name: "profiles", rls_enabled: true, columns: [{ name: "id", type: "uuid", nullable: false }], policies: [{ name: "own", command: "SELECT", roles: ["authenticated"], using: "(auth.uid() = id)", check: null }] },
    { name: "leaky", rls_enabled: false, columns: "[]", policies: "[]" },
    { name: "locked", rls_enabled: "t", columns: [], policies: [] },
    { name: "guestbook", rls_enabled: true, columns: [], policies: [{ name: "anyone writes", command: "INSERT", roles: "{anon}", using: null, check: "true" }, { name: "anyone reads", command: "SELECT", roles: ["public"], using: "true", check: null }] },
  ];
  const tables = parseSchemaRows(rows);
  assert.equal(tables.length, 4);
  assert.equal(tables[2].rlsEnabled, true);
  assert.deepEqual(tables[3].policies[0].roles, ["anon"]);
  const f = assessSchema(tables);
  const codes = f.map((x) => `${x.severity}:${x.code}`);
  assert.ok(codes.includes("high:db.rls_disabled:leaky"));
  assert.ok(codes.includes("info:db.rls_no_policies:locked"));
  assert.ok(codes.includes("high:db.open_write:guestbook:anyone writes"));
  assert.ok(codes.includes("medium:db.open_read:guestbook:anyone reads"));
  assert.ok(!codes.some((c) => c.includes("profiles")));
  assert.deepEqual(parseSchemaRows({ result: [] }), []);
  assert.deepEqual(parseSchemaRows("nope"), []);
});

test("approval fingerprints are stable across key order and change with content", () => {
  assert.equal(planFingerprint({ a: 1, b: { c: 2, d: [1, 2] } }), planFingerprint({ b: { d: [1, 2], c: 2 }, a: 1 }));
  assert.notEqual(planFingerprint({ sql: "select 1" }), planFingerprint({ sql: "select 2" }));
});

test("Stage 5 MCP tools are live, honest about writes, and nothing sensitive is advertised", () => {
  assert.equal(MAGIC_MCP_LIVE_STAGE, 5);
  const live = new Set(liveTools().map((t) => t.name));
  for (const name of ["magic_get_database", "magic_create_database", "magic_get_database_schema", "magic_check_database_security", "magic_plan_migration", "magic_get_approval"]) {
    assert.ok(live.has(name), name);
    assert.ok(IMPLEMENTED_TOOL_NAMES.includes(name), name);
  }
  assert.ok(!live.has("magic_apply_migration"));
  const planMig = MAGIC_TOOLS.find((t) => t.name === "magic_plan_migration")!;
  assert.equal(planMig.sensitivity, "write");
  const create = liveTools().find((t) => t.name === "magic_create_database")!;
  assert.equal(create.readOnly, false);
  assert.equal(create.scope, "magic:write");
});
