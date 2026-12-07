import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { verifyGithubSignature } from "@/lib/magic/providers/github/webhook";
import { classifyGithubError, githubRequest } from "@/lib/magic/providers/github/api";
import { parseTokenResponse, exchangeCode, refreshAccessToken, authorizeUrl, installUrl, GithubOAuthError } from "@/lib/magic/providers/github/oauth";
import { ProviderError } from "@/lib/magic/providers/types";
import { renderStarter, repositoryName } from "@/lib/magic/templates/starter";
import { safeReturnTo } from "@/lib/magic/server/oauth-states";
import { inferSetupPlan } from "@/lib/magic/requirements";
import { redactString } from "@/lib/magic/redact";

const cfg = { slug: "magic-setup", clientId: "Iv1.abc", clientSecret: "shh", webhookSecret: "whsec" };

// ── Webhook signatures ──────────────────────────────────────────────────────

test("verifyGithubSignature accepts the right HMAC and rejects everything else", () => {
  const body = JSON.stringify({ action: "deleted", installation: { id: 1 } });
  const sig = "sha256=" + createHmac("sha256", "whsec").update(body).digest("hex");
  assert.equal(verifyGithubSignature(body, sig, "whsec"), true);
  assert.equal(verifyGithubSignature(body, sig, "other"), false);
  assert.equal(verifyGithubSignature(body + " ", sig, "whsec"), false);
  assert.equal(verifyGithubSignature(body, null, "whsec"), false);
  assert.equal(verifyGithubSignature(body, "sha1=" + "0".repeat(40), "whsec"), false);
  assert.equal(verifyGithubSignature(body, "sha256=zz", "whsec"), false);
  assert.equal(verifyGithubSignature(body, sig.toUpperCase(), "whsec"), false);
});

// ── Error classification ────────────────────────────────────────────────────

test("classifyGithubError maps statuses and rate limits", () => {
  const h = (o: Record<string, string> = {}) => new Headers(o);
  assert.equal(classifyGithubError(401, h(), "Bad credentials").kind, "unauthorised");
  assert.equal(classifyGithubError(403, h(), "Resource not accessible by integration").kind, "forbidden");
  const rl = classifyGithubError(403, h({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 30) }), "API rate limit exceeded");
  assert.equal(rl.kind, "rate_limited");
  assert.ok((rl.retryAfterMs ?? 0) > 0);
  assert.equal(classifyGithubError(429, h({ "retry-after": "5" }), "slow down").retryAfterMs, 5000);
  assert.equal(classifyGithubError(403, h(), "You have exceeded a secondary rate limit").kind, "rate_limited");
  assert.equal(classifyGithubError(404, h(), "Not Found").kind, "not_found");
  assert.equal(classifyGithubError(422, h(), "Repository creation failed: name already exists on this account").kind, "conflict");
  assert.equal(classifyGithubError(422, h(), "Validation Failed").kind, "validation");
  assert.equal(classifyGithubError(502, h(), "Bad gateway").kind, "unavailable");
});

test("githubRequest: fixed host, headers, allow-list, redacted errors, GET retry", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const ok = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ login: "sunny" }), { status: 200 });
  }) as unknown as typeof fetch;
  const r = await githubRequest<{ login: string }>("ghu_" + "x".repeat(36), "GET", "/user", { fetchImpl: ok });
  assert.equal(r.data.login, "sunny");
  assert.equal(calls[0].url, "https://api.github.com/user");
  const headers = calls[0].init.headers as Record<string, string>;
  assert.equal(headers["X-GitHub-Api-Version"], "2022-11-28");
  assert.equal(calls[0].init.redirect, "error");
  await assert.rejects(githubRequest("t", "GET", "https://evil.example/x", { fetchImpl: ok }));

  const notFound = (async () => new Response(JSON.stringify({ message: "Not Found" }), { status: 404 })) as unknown as typeof fetch;
  assert.equal((await githubRequest("t", "GET", "/repos/a/b", { fetchImpl: notFound, allow: [404] })).status, 404);
  await assert.rejects(githubRequest("t", "GET", "/repos/a/b", { fetchImpl: notFound, retries: 0 }), (e: unknown) => e instanceof ProviderError && e.kind === "not_found");

  const leaky = (async () =>
    new Response(JSON.stringify({ message: "token ghu_" + "s".repeat(36) + " is bad" }), { status: 401 })) as unknown as typeof fetch;
  await assert.rejects(githubRequest("t", "POST", "/user/repos", { fetchImpl: leaky, body: {} }), (e: unknown) => {
    assert.ok(e instanceof ProviderError);
    assert.ok(!e.message.includes("s".repeat(36)), "token must be redacted from errors");
    return true;
  });

  let n = 0;
  const flaky = (async () => {
    n++;
    if (n === 1) throw new TypeError("network");
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  await githubRequest("t", "GET", "/user", { fetchImpl: flaky });
  assert.equal(n, 2, "GET retried once after a network error");

  let posts = 0;
  const failingPost = (async () => {
    posts++;
    throw new TypeError("network");
  }) as unknown as typeof fetch;
  await assert.rejects(githubRequest("t", "POST", "/user/repos", { fetchImpl: failingPost, body: {} }));
  assert.equal(posts, 1, "writes are never retried blindly");
});

// ── OAuth ───────────────────────────────────────────────────────────────────

test("authorize + install URLs carry PKCE S256 and state", () => {
  const u = new URL(authorizeUrl(cfg, { redirectUri: "https://x.test/cb", state: "st", codeChallenge: "ch" }));
  assert.equal(u.origin + u.pathname, "https://github.com/login/oauth/authorize");
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.equal(u.searchParams.get("code_challenge"), "ch");
  assert.equal(u.searchParams.get("state"), "st");
  assert.equal(installUrl(cfg), "https://github.com/apps/magic-setup/installations/new");
});

test("parseTokenResponse: expiries, errors returned with HTTP 200", () => {
  const now = Date.UTC(2026, 11, 7);
  const t = parseTokenResponse({ access_token: "ghu_a", refresh_token: "ghr_b", expires_in: 28800, refresh_token_expires_in: 15811200 }, now);
  assert.equal(t.accessExpiresAt?.getTime(), now + 28800_000);
  assert.equal(t.refreshExpiresAt?.getTime(), now + 15811200_000);
  assert.equal(parseTokenResponse({ access_token: "gho_x" }, now).refreshToken, null);
  assert.throws(() => parseTokenResponse({ error: "bad_verification_code" }), (e: unknown) => e instanceof GithubOAuthError && e.code === "bad_verification_code");
  assert.throws(() => parseTokenResponse({}), GithubOAuthError);
});

test("exchangeCode sends the PKCE verifier; refresh uses grant_type=refresh_token", async () => {
  const bodies: URLSearchParams[] = [];
  const f = (async (_u: string, init: RequestInit) => {
    bodies.push(init.body as URLSearchParams);
    return new Response(JSON.stringify({ access_token: "ghu_1", refresh_token: "ghr_1", expires_in: 28800 }), { status: 200 });
  }) as unknown as typeof fetch;
  await exchangeCode(cfg, { code: "c", redirectUri: "https://x.test/cb", codeVerifier: "v" }, f);
  assert.equal(bodies[0].get("code_verifier"), "v");
  assert.equal(bodies[0].get("redirect_uri"), "https://x.test/cb");
  await refreshAccessToken(cfg, "ghr_1", f);
  assert.equal(bodies[1].get("grant_type"), "refresh_token");
  assert.equal(bodies[1].get("refresh_token"), "ghr_1");

  const bad = (async () => new Response(JSON.stringify({ error: "bad_refresh_token" }), { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(refreshAccessToken(cfg, "old", bad), (e: unknown) => e instanceof GithubOAuthError && e.code === "bad_refresh_token");
  const down = (async () => {
    throw new TypeError("down");
  }) as unknown as typeof fetch;
  await assert.rejects(refreshAccessToken(cfg, "x", down), (e: unknown) => e instanceof GithubOAuthError && e.code === "unavailable");
});

test("safeReturnTo only allows internal /magic paths", () => {
  assert.equal(safeReturnTo("/magic/projects/abc/infrastructure"), "/magic/projects/abc/infrastructure");
  assert.equal(safeReturnTo("/magic/connect?x=1"), "/magic/connect?x=1");
  for (const bad of ["https://evil.test", "//evil.test", "/magic//evil.test", "/magic/../admin", "/admin-panel", "/magic\\evil", "javascript:alert(1)", null, ""]) {
    assert.equal(safeReturnTo(bad as string | null), "/magic/connect", String(bad));
  }
});

test("GitHub user and refresh tokens are redacted from logs", () => {
  for (const tok of ["ghu_" + "a".repeat(36), "ghr_" + "b".repeat(76)]) {
    assert.ok(!redactString(`x ${tok} y`).includes(tok));
  }
});

// ── Starter template ────────────────────────────────────────────────────────

const plan = (o: Parameters<typeof inferSetupPlan>[0]) => inferSetupPlan(o);

test("starter: static site has no Supabase files; data sites do", () => {
  const stat = renderStarter({
    name: "Sunny Salon",
    slug: "sunny-salon",
    description: "Hair and nails in Leeds",
    siteType: "business",
    plan: plan({ siteType: "business", needsAccounts: "no", needsEmail: "no", needsPayments: "no", hasDomain: "no" }),
  });
  for (const f of ["package.json", "app/page.tsx", "app/layout.tsx", "CLAUDE.md", "AGENTS.md", "README.md", "docs/PROJECT_CONTEXT.md", ".gitignore", ".env.example"]) {
    assert.ok(stat[f], `missing ${f}`);
  }
  assert.equal(stat["lib/supabase/client.ts"], undefined);
  assert.ok(!JSON.parse(stat["package.json"]).dependencies["@supabase/supabase-js"]);
  assert.ok(stat[".gitignore"].includes(".env"));

  const db = renderStarter({
    name: "Club",
    slug: "club",
    description: null,
    siteType: "membership",
    plan: plan({ siteType: "membership", needsAccounts: "yes", needsEmail: "no", needsPayments: "no", hasDomain: "no" }),
  });
  assert.ok(db["lib/supabase/client.ts"] && db["lib/supabase/server.ts"]);
  assert.ok(JSON.parse(db["package.json"]).dependencies["@supabase/supabase-js"]);
  for (const [path, content] of Object.entries(db)) {
    assert.ok(!/service_role|sk_live|ghp_/i.test(content.replace(/SUPABASE_SERVICE_ROLE_KEY/g, "")), `no secrets in ${path}`);
  }
});

test("starter: customer text can't break out of generated code", () => {
  const evil = 'Bob\'s "Shop" `${process.env.X}` </script><script>alert(1)</script> */ //';
  const files = renderStarter({
    name: evil,
    slug: "bobs-shop",
    description: evil,
    siteType: "shop",
    plan: plan({ siteType: "shop", needsAccounts: "no", needsEmail: "no", needsPayments: "no", hasDomain: "no" }),
  });
  const site = files["lib/site.ts"];
  assert.ok(site, "customer text lives in lib/site.ts as JSON");
  for (const f of ["app/page.tsx", "app/layout.tsx", "app/not-found.tsx"]) {
    assert.ok(!files[f].includes("<script>"), `${f} must not inline customer text`);
    assert.ok(!files[f].includes("process.env.X"), f);
  }
  // Customer text sits only inside a JSON (double-quoted) literal, which TypeScript can't interpolate.
  const m = site.match(/export const site = ([\s\S]*) as const;/);
  assert.ok(m, "site.ts exports a JSON literal");
  const parsed = JSON.parse(m![1]) as { name: string; description: string };
  assert.ok(parsed.name.startsWith("Bob"));
  assert.ok(!parsed.name.includes("\n"));
  JSON.parse(files["package.json"]);
});

test("repositoryName produces valid GitHub names", () => {
  assert.equal(repositoryName("sunny-salon"), "sunny-salon");
  assert.equal(repositoryName("Sunny Salon!!"), "sunny-salon");
  assert.equal(repositoryName("..."), "my-website");
  assert.equal(repositoryName(""), "my-website");
  assert.ok(repositoryName("a".repeat(300)).length <= 90);
  assert.match(repositoryName("ça va / ok"), /^[a-z0-9._-]+$/);
});
