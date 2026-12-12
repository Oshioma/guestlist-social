import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { verifyVercelSignature } from "@/lib/magic/providers/vercel/webhook";
import { classifyVercelError, vercelRequest, VercelApiError } from "@/lib/magic/providers/vercel/api";
import { vercelInstallUrl, parseInstallation, parseShortLivedToken, mintShortLivedToken, exchangeInstallCode, VercelOAuthError } from "@/lib/magic/providers/vercel/oauth";
import { mapDeploymentState, pickLiveAlias, vercelProjectName, buildLogLines } from "@/lib/magic/server/vercel";

const cfg = { slug: "magic-setup", clientId: "oac_abc", clientSecret: "shh" };

test("verifyVercelSignature: HMAC-SHA1 hex of the raw body with the client secret", () => {
  const body = JSON.stringify({ id: "evt_1", type: "deployment.succeeded" });
  const sig = createHmac("sha1", "shh").update(body).digest("hex");
  assert.equal(verifyVercelSignature(body, sig, "shh"), true);
  assert.equal(verifyVercelSignature(body, sig, "other"), false);
  assert.equal(verifyVercelSignature(body + " ", sig, "shh"), false);
  assert.equal(verifyVercelSignature(body, null, "shh"), false);
  assert.equal(verifyVercelSignature(body, "sha1=" + sig, "shh"), false);
  assert.equal(verifyVercelSignature(body, sig.toUpperCase(), "shh"), false);
  assert.equal(verifyVercelSignature(body, createHmac("sha256", "shh").update(body).digest("hex"), "shh"), false);
});

test("classifyVercelError maps statuses and Vercel codes", () => {
  const h = (o: Record<string, string> = {}) => new Headers(o);
  assert.equal(classifyVercelError(401, h(), null).kind, "unauthorised");
  assert.equal(classifyVercelError(403, h(), "integration_configuration_disabled").kind, "unauthorised");
  assert.equal(classifyVercelError(403, h(), "forbidden").kind, "forbidden");
  assert.equal(classifyVercelError(402, h(), null).kind, "quota");
  assert.equal(classifyVercelError(404, h(), "not_found").kind, "not_found");
  assert.equal(classifyVercelError(409, h(), "conflict").kind, "conflict");
  assert.equal(classifyVercelError(400, h(), "bad_request").kind, "validation");
  const rl = classifyVercelError(429, h({ "retry-after": "7" }), "rate_limited");
  assert.equal(rl.kind, "rate_limited");
  assert.equal(rl.retryAfterMs, 7000);
  assert.equal(classifyVercelError(503, h(), null).kind, "unavailable");
});

test("vercelRequest: fixed host, teamId, Bearer token, error code, no blind write retries", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const ok = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ id: "prj_1" }), { status: 200 });
  }) as unknown as typeof fetch;
  await vercelRequest("tok", "GET", "/v9/projects/site?x=1", { teamId: "team_abc", fetchImpl: ok });
  const u = new URL(calls[0].url);
  assert.equal(u.origin, "https://api.vercel.com");
  assert.equal(u.searchParams.get("teamId"), "team_abc");
  assert.equal(u.searchParams.get("x"), "1");
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, "Bearer tok");
  assert.equal(calls[0].init.redirect, "error");
  await vercelRequest("tok", "GET", "/v2/user", { fetchImpl: ok });
  assert.equal(new URL(calls[1].url).searchParams.has("teamId"), false, "personal installs send no teamId");
  await assert.rejects(vercelRequest("tok", "GET", "https://evil.test/x", { fetchImpl: ok }));
  await vercelRequest("tok", "GET", "//evil.test/x", { fetchImpl: ok });
  assert.equal(new URL(calls[2].url).host, "api.vercel.com", "a protocol-relative path still stays on api.vercel.com");

  const bad = (async () => new Response(JSON.stringify({ error: { code: "forbidden", message: "Not authorized: token vca_" + "s".repeat(30) } }), { status: 403 })) as unknown as typeof fetch;
  await assert.rejects(vercelRequest("tok", "POST", "/v11/projects", { body: {}, fetchImpl: bad }), (e: unknown) => {
    assert.ok(e instanceof VercelApiError);
    assert.equal(e.code, "forbidden");
    assert.equal(e.kind, "forbidden");
    return true;
  });
  let posts = 0;
  const flaky = (async () => {
    posts++;
    return new Response("{}", { status: 502 });
  }) as unknown as typeof fetch;
  await assert.rejects(vercelRequest("tok", "POST", "/v13/deployments", { body: {}, fetchImpl: flaky }));
  assert.equal(posts, 1, "a failed deployment create is never retried blindly");
});

test("install URL carries state; install exchange keeps installation + team, validates ids", async () => {
  const u = new URL(vercelInstallUrl(cfg, "st"));
  assert.equal(u.origin + u.pathname, "https://vercel.com/integrations/magic-setup/new");
  assert.equal(u.searchParams.get("state"), "st");
  const inst = parseInstallation({ access_token: "tok", installation_id: "icfg_abc123", team_id: "team_1", user_id: "u1", token_type: "Bearer" });
  assert.deepEqual([inst.installationId, inst.teamId], ["icfg_abc123", "team_1"]);
  assert.equal(parseInstallation({ access_token: "tok", installation_id: "icfg_x", team_id: null }).teamId, null);
  assert.throws(() => parseInstallation({ access_token: "tok", installation_id: "../../etc" }), VercelOAuthError);
  assert.throws(() => parseInstallation({ installation_id: "icfg_x" }), VercelOAuthError);

  let body: URLSearchParams | null = null;
  const f = (async (_u: string, init: RequestInit) => {
    body = init.body as URLSearchParams;
    return new Response(JSON.stringify({ access_token: "t", installation_id: "icfg_9", team_id: null }), { status: 200 });
  }) as unknown as typeof fetch;
  await exchangeInstallCode(cfg, { code: "c", redirectUri: "https://x.test/cb" }, f);
  assert.equal(body!.get("code"), "c");
  assert.equal(body!.get("client_id"), "oac_abc");
  assert.equal(body!.get("redirect_uri"), "https://x.test/cb");
});

test("short-lived tokens: client_credentials + Basic auth only, 1 h default expiry", async () => {
  let seen: RequestInit | null = null;
  const f = (async (_u: string, init: RequestInit) => {
    seen = init;
    return new Response(JSON.stringify({ access_token: "vca_x", token_type: "Bearer", expires_in: 3600, team_id: "team_1" }), { status: 200 });
  }) as unknown as typeof fetch;
  const t = await mintShortLivedToken(cfg, "icfg_abc", f);
  assert.equal(t.accessToken, "vca_x");
  const b = seen!.body as URLSearchParams;
  assert.equal(b.get("grant_type"), "client_credentials");
  assert.equal(b.get("installation_id"), "icfg_abc");
  assert.equal(b.has("client_secret"), false, "don't send the secret in both Basic and the body");
  assert.equal((seen!.headers as Record<string, string>).Authorization, "Basic " + Buffer.from("oac_abc:shh").toString("base64"));
  const now = Date.UTC(2026, 11, 12);
  assert.equal(parseShortLivedToken({ access_token: "a" }, now).expiresAt.getTime(), now + 3600_000);
  await assert.rejects(mintShortLivedToken(cfg, "not-an-icfg", f), VercelOAuthError);
  const limited = (async () => new Response(JSON.stringify({ error: "rate_limit_exceeded" }), { status: 429 })) as unknown as typeof fetch;
  await assert.rejects(mintShortLivedToken(cfg, "icfg_abc", limited), (e: unknown) => e instanceof VercelOAuthError && e.code === "rate_limit_exceeded");
});

test("deployment states, live alias choice, project names", () => {
  assert.equal(mapDeploymentState("READY"), "ready");
  assert.equal(mapDeploymentState("INITIALIZING"), "building");
  assert.equal(mapDeploymentState("BLOCKED"), "queued");
  assert.equal(mapDeploymentState("ERROR"), "error");
  assert.equal(mapDeploymentState("weird"), "queued");
  assert.equal(pickLiveAlias(["sunny-salon-erin.vercel.app", "sunny-salon.vercel.app"]), "sunny-salon.vercel.app");
  assert.equal(pickLiveAlias(["sunny-salon.vercel.app", "www.sunnysalon.co.uk", "sunnysalon.co.uk"]), "sunnysalon.co.uk");
  assert.equal(pickLiveAlias(["bad host/<script>"]), null);
  assert.equal(pickLiveAlias([]), null);
  assert.equal(vercelProjectName("Sunny-Salon"), "sunny-salon");
  assert.equal(vercelProjectName("a---b"), "a--b");
  assert.equal(vercelProjectName("..."), "my-website");
  assert.ok(vercelProjectName("x".repeat(200)).length <= 90);
});

test("build logs: text only, ANSI stripped, secrets redacted, capped", () => {
  const events = [
    { type: "command", payload: { text: "Running \"npm run build\"" } },
    { type: "stdout", payload: { text: "\u001b[32m✓ Compiled\u001b[0m\nline two" } },
    { type: "stderr", payload: { text: "Error: bad token ghp_" + "a".repeat(36) } },
    { type: "delimiter", payload: { text: "ignored" } },
    { type: "stdout", payload: {} },
  ];
  const lines = buildLogLines(events);
  assert.deepEqual(lines.slice(0, 3), ['Running "npm run build"', "✓ Compiled", "line two"]);
  assert.ok(!lines.join("\n").includes("a".repeat(36)));
  assert.ok(!lines.includes("ignored"));
  assert.equal(buildLogLines(Array.from({ length: 500 }, (_, i) => ({ type: "stdout", payload: { text: `l${i}` } }))).length, 200);
  assert.deepEqual(buildLogLines({ not: "an array" }), []);
});
