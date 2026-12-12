import { test } from "node:test";
import assert from "node:assert/strict";
import { resendClientDocUrl, resendClientDocument, resendOAuthConfig, RESEND_CLIENT_DOC_PATH } from "@/lib/magic/providers/resend/config";
import {
  exchangeResendCode,
  isDeadGrant,
  parseResendToken,
  peekJwtClaims,
  refreshResendToken,
  resendAuthorizeUrl,
  resendTeamHint,
  ResendOAuthError,
} from "@/lib/magic/providers/resend/oauth";
import { classifyResendError, resendRequest, ResendApiError } from "@/lib/magic/providers/resend/api";
import {
  checkSummary,
  createDomainError,
  dmarcRecord,
  emailRecords,
  emailStatus,
  fromHeader,
  hostInZone,
  isDmarc,
  normaliseFromName,
  normaliseLocalPart,
  recordFqdn,
  testEmail,
  unquoteTxt,
  type ResendDomain,
} from "@/lib/magic/providers/resend/email";
import { STEP_DEFINITIONS, stepsForPlan } from "@/lib/magic/workflow/definition";
import { inferSetupPlan } from "@/lib/magic/requirements";
import { MAGIC_TOOLS, MAGIC_MCP_LIVE_STAGE } from "@/lib/magic/mcp/catalog";
import { liveTools } from "@/lib/magic/mcp/tools";
import { providerActivation } from "@/lib/magic/providers/registry";
import { redactString } from "@/lib/magic/redact";

// Resend's documented Retrieve Domain example (resend.com/docs, 2026-12-12), trimmed.
const DOMAIN: ResendDomain = {
  id: "d91cd9bd-1176-453e-8fc1-35364d380206",
  name: "example.com",
  status: "not_started",
  region: "us-east-1",
  records: [
    { record: "SPF", name: "send", type: "MX", ttl: "Auto", status: "not_started", value: "feedback-smtp.us-east-1.amazonses.com", priority: 10 },
    { record: "SPF", name: "send", value: '"v=spf1 include:amazonses.com ~all"', type: "TXT", ttl: "Auto", status: "not_started" },
    { record: "SPF", name: "mail", value: "send.forge.rmta.net", type: "CNAME", ttl: "Auto", status: "not_started" },
    { record: "DKIM", name: "resend._domainkey", value: "p=MIGfMA0GCSqGSIb3DQEB", type: "TXT", status: "not_started", ttl: "Auto" },
    { record: "Tracking", name: "links.example.com", type: "CNAME", value: "links1.resend-dns.com", ttl: "Auto", status: "not_started" },
  ],
};

// ── Client identity ─────────────────────────────────────────────────────────

test("metadata document URL: https only, exact lowercase host, no port", () => {
  assert.equal(resendClientDocUrl("https://GuestlistSocial.com"), `https://guestlistsocial.com${RESEND_CLIENT_DOC_PATH}`);
  assert.equal(resendClientDocUrl("http://localhost:3000"), null);
  assert.equal(resendClientDocUrl("https://example.com:8443"), null);
  assert.equal(resendClientDocUrl("not a url"), null);
});

test("metadata document follows Resend's CIMD rules", () => {
  const doc = resendClientDocument("https://guestlistsocial.com")!;
  assert.equal(doc.client_id, "https://guestlistsocial.com/api/magic/oauth/clients/resend.json");
  assert.deepEqual(doc.redirect_uris, ["https://guestlistsocial.com/api/magic/oauth/resend/callback"]);
  assert.equal(doc.token_endpoint_auth_method, "none", "a public document can't carry a secret");
  assert.equal(doc.scope, "full_access", "scope passed explicitly");
  assert.ok((doc.grant_types as string[]).includes("authorization_code"));
  assert.ok(!("client_secret" in doc) && !("jwks" in doc));
  assert.ok(JSON.stringify(doc).length < 5 * 1024, "Resend's 5 KB limit");
});

test("client config: registered client wins; otherwise the document; switch-off honoured", () => {
  const saved = { ...process.env };
  try {
    delete process.env.MAGIC_RESEND_OAUTH_CLIENT_ID;
    delete process.env.MAGIC_RESEND_DISABLED;
    assert.equal(resendOAuthConfig("https://guestlistsocial.com")?.kind, "metadata_document");
    assert.equal(resendOAuthConfig("http://localhost:3000"), null);
    process.env.MAGIC_RESEND_OAUTH_CLIENT_ID = "550e8400-e29b-41d4-a716-446655440000";
    process.env.MAGIC_RESEND_OAUTH_CLIENT_SECRET = "s";
    const reg = resendOAuthConfig("http://localhost:3000")!;
    assert.equal(reg.kind, "registered");
    assert.equal(reg.clientSecret, "s");
    process.env.MAGIC_RESEND_DISABLED = "1";
    assert.equal(resendOAuthConfig("https://guestlistsocial.com"), null);
  } finally {
    process.env = saved;
  }
});

test("Resend shows as available with no env (metadata document)", () => {
  const a = providerActivation("resend");
  assert.equal(a.status, "available");
  assert.deepEqual(a.missingEnv, []);
});

// ── OAuth ───────────────────────────────────────────────────────────────────

const PUBLIC = { clientId: "https://guestlistsocial.com/api/magic/oauth/clients/resend.json", clientSecret: null, kind: "metadata_document" as const };
const CONFIDENTIAL = { clientId: "550e8400-e29b-41d4-a716-446655440000", clientSecret: "se:cret", kind: "registered" as const };

test("authorize URL: PKCE S256, explicit scope, exact redirect", () => {
  const u = new URL(resendAuthorizeUrl(PUBLIC, { redirectUri: "https://guestlistsocial.com/api/magic/oauth/resend/callback", state: "st", codeChallenge: "ch" }));
  assert.equal(u.origin + u.pathname, "https://api.resend.com/oauth/authorize");
  assert.equal(u.searchParams.get("client_id"), PUBLIC.clientId);
  assert.equal(u.searchParams.get("response_type"), "code");
  assert.equal(u.searchParams.get("scope"), "full_access");
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.equal(u.searchParams.get("state"), "st");
  assert.ok(!u.searchParams.has("resource"), "Resend ignores RFC 8707; don't rely on it");
});

test("token parsing: 900 s default, rotated refresh token, scopes", () => {
  const now = 1_000_000;
  const t = parseResendToken({ access_token: "a.b.c", token_type: "Bearer", expires_in: 900, refresh_token: "r2", scope: "full_access" }, now);
  assert.equal(t.accessExpiresAt.getTime(), now + 900_000);
  assert.equal(t.refreshToken, "r2");
  assert.deepEqual(t.scopes, ["full_access"]);
  assert.equal(parseResendToken({ access_token: "x", expires_in: -5 }, now).accessExpiresAt.getTime(), now + 900_000);
  assert.throws(() => parseResendToken({ error: "invalid_grant" }), ResendOAuthError);
  assert.throws(() => parseResendToken({}), ResendOAuthError);
});

function capture(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { f, calls };
}

test("public client: client_id in the form body, no Authorization header", async () => {
  const { f, calls } = capture(200, { access_token: "a", expires_in: 900, refresh_token: "r" });
  await exchangeResendCode(PUBLIC, { code: "c", redirectUri: "https://x/cb", codeVerifier: "v" }, f);
  const body = new URLSearchParams(String(calls[0].init.body));
  assert.equal(body.get("grant_type"), "authorization_code");
  assert.equal(body.get("client_id"), PUBLIC.clientId);
  assert.equal(body.get("code_verifier"), "v");
  assert.ok(!body.has("client_secret"));
  const h = calls[0].init.headers as Record<string, string>;
  assert.ok(!h.Authorization);
  assert.equal(h["Content-Type"], "application/x-www-form-urlencoded");
  assert.ok(h["User-Agent"]);
});

test("confidential client: Basic auth with URL-encoded parts, never a body secret as well", async () => {
  const { f, calls } = capture(200, { access_token: "a", expires_in: 900, refresh_token: "r" });
  await refreshResendToken(CONFIDENTIAL, "r1", f);
  const h = calls[0].init.headers as Record<string, string>;
  assert.equal(h.Authorization, `Basic ${Buffer.from(`${CONFIDENTIAL.clientId}:se%3Acret`).toString("base64")}`);
  const body = new URLSearchParams(String(calls[0].init.body));
  assert.ok(!body.has("client_secret") && !body.has("client_id"));
  assert.equal(body.get("grant_type"), "refresh_token");
  assert.equal(body.get("refresh_token"), "r1");
});

test("a replayed/expired refresh token means reconnect; outages don't", async () => {
  const { f } = capture(400, { error: "invalid_grant", error_description: "reused" });
  await assert.rejects(refreshResendToken(PUBLIC, "old", f), (e) => isDeadGrant(e));
  const { f: f5 } = capture(503, { error: "temporarily_unavailable" });
  await assert.rejects(refreshResendToken(PUBLIC, "r", f5), (e) => !isDeadGrant(e));
  const boom = (async () => {
    throw new Error("net");
  }) as unknown as typeof fetch;
  await assert.rejects(refreshResendToken(PUBLIC, "r", boom), (e) => e instanceof ResendOAuthError && e.code === "unavailable" && !isDeadGrant(e));
});

test("JWT claims are only peeked (labels), and junk is ignored", () => {
  const jwt = `x.${Buffer.from(JSON.stringify({ sub: "team_123", exp: 1 })).toString("base64url")}.sig`;
  assert.equal(peekJwtClaims(jwt)?.sub, "team_123");
  assert.equal(resendTeamHint(jwt), "team_123");
  assert.equal(peekJwtClaims("nope"), null);
  assert.equal(resendTeamHint(`x.${Buffer.from('{"sub":"bad id with spaces"}').toString("base64url")}.y`), null);
});

// ── API client ──────────────────────────────────────────────────────────────

test("Resend errors are classified, not string-matched by callers", () => {
  const h = new Headers();
  assert.equal(classifyResendError(403, h, "validation_error", "The example.com domain has been registered already.").kind, "conflict");
  assert.equal(classifyResendError(403, h, "invalid_permission", "Access token is missing required scopes.").kind, "forbidden");
  assert.equal(classifyResendError(401, h, "restricted_api_key", "This API key is restricted to only send emails.").kind, "forbidden");
  assert.equal(classifyResendError(401, h, "validation_error", "API key is invalid").kind, "unauthorised");
  assert.equal(classifyResendError(403, h, "validation_error", "You have reached the domain limit of your plan").kind, "quota");
  assert.equal(classifyResendError(409, h, "resource_locked", "Another request is already updating this resource.").kind, "unavailable");
  assert.equal(classifyResendError(422, h, "invalid_parameter", "The id must be a valid UUID.").kind, "validation");
  const rl = classifyResendError(429, new Headers({ "retry-after": "2" }), "rate_limit_exceeded", "Too many requests");
  assert.equal(rl.kind, "rate_limited");
  assert.equal(rl.retryAfterMs, 2000);
  assert.equal(classifyResendError(502, h, null, "").kind, "unavailable");
});

const FAKE_KEY = ["re", "ab".repeat(12)].join("_");

test("resendRequest: fixed host, User-Agent, idempotency key, redacted errors", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ statusCode: 422, name: "validation_error", message: `bad key ${FAKE_KEY}` }), { status: 422 });
  }) as unknown as typeof fetch;
  await assert.rejects(resendRequest("tok", "POST", "/emails", { body: { a: 1 }, idempotencyKey: "k1", fetchImpl: f }), (e) => {
    assert.ok(e instanceof ResendApiError);
    assert.equal(e.kind, "validation");
    assert.ok(!e.message.includes(FAKE_KEY), "keys never echo into errors");
    return true;
  });
  const h = calls[0].init.headers as Record<string, string>;
  assert.equal(calls[0].url, "https://api.resend.com/emails");
  assert.equal(h["User-Agent"], "Magic-Setup");
  assert.equal(h["Idempotency-Key"], "k1");
  await assert.rejects(resendRequest("t", "GET", "https://evil.example/x"));
  await assert.rejects(resendRequest("t", "GET", "//evil.example/x"));
  await assert.rejects(resendRequest("t", "POST", "/oauth/token"), "token calls go through oauth.ts only");
});

test("resendRequest retries a 429 GET and gives up on POST without an idempotency key", async () => {
  let n = 0;
  const f = (async () => {
    n++;
    return n === 1 ? new Response("{}", { status: 429, headers: { "retry-after": "0" } }) : new Response(JSON.stringify({ ok: 1 }), { status: 200 });
  }) as unknown as typeof fetch;
  const r = await resendRequest<{ ok: number }>("t", "GET", "/domains", { fetchImpl: f });
  assert.equal(r.data.ok, 1);
  n = 0;
  await assert.rejects(resendRequest("t", "POST", "/domains", { body: {}, fetchImpl: f }), (e) => e instanceof ResendApiError && e.kind === "rate_limited");
});

// ── Records ─────────────────────────────────────────────────────────────────

test("record names: relative to the Resend domain, then to the zone apex", () => {
  assert.equal(recordFqdn("send", "example.com"), "send.example.com");
  assert.equal(recordFqdn("links.example.com", "example.com"), "links.example.com");
  assert.equal(recordFqdn("@", "example.com"), "example.com");
  assert.equal(hostInZone("send.mail.shop.co.uk", "shop.co.uk"), "send.mail");
  assert.equal(hostInZone("shop.co.uk", "shop.co.uk"), "@");
  assert.equal(unquoteTxt('"v=spf1 include:amazonses.com ~all"'), "v=spf1 include:amazonses.com ~all");
});

test("exact records from Resend's answer: SPF + DKIM required, Forge/tracking optional", () => {
  const rs = emailRecords(DOMAIN);
  const req = rs.filter((r) => r.required);
  assert.equal(req.length, 3);
  const mx = rs.find((r) => r.type === "MX")!;
  assert.deepEqual([mx.host, mx.value, mx.priority, mx.purpose], ["send", "feedback-smtp.us-east-1.amazonses.com", 10, "spf"]);
  const spf = rs.find((r) => r.type === "TXT" && r.purpose === "spf")!;
  assert.equal(spf.value, "v=spf1 include:amazonses.com ~all", "quotes stripped for DNS panels");
  const dkim = rs.find((r) => r.purpose === "dkim")!;
  assert.equal(dkim.host, "resend._domainkey");
  assert.equal(dkim.fqdn, "resend._domainkey.example.com");
  assert.ok(rs.filter((r) => r.purpose === "optional").every((r) => !r.required));
  assert.equal(rs.find((r) => r.host === "mail")?.purpose, "optional", "Forge isn't needed to send");
});

test("subdomain sending: hosts are relative to the zone apex", () => {
  const rs = emailRecords({ ...DOMAIN, name: "mail.shop.com" });
  assert.equal(rs.find((r) => r.type === "MX")!.host, "send.mail");
  assert.equal(rs.find((r) => r.purpose === "dkim")!.fqdn, "resend._domainkey.mail.shop.com");
});

test("malformed records are dropped, never shown", () => {
  const rs = emailRecords({ name: "example.com", records: [{ type: "A", name: "x", value: "1.2.3.4" }, { type: "TXT", name: "x" }, { type: "TXT", name: "bad name!", value: "v" }] });
  assert.equal(rs.length, 0);
  assert.equal(emailRecords({ name: "not a domain", records: DOMAIN.records }).length, 0);
});

test("status: verified only when Resend says so and SPF + DKIM pass", () => {
  const none = emailRecords(DOMAIN);
  assert.equal(emailStatus("not_started", none), "dns_required");
  assert.equal(emailStatus("pending", none), "verifying");
  assert.equal(emailStatus("failed", none), "error");
  assert.equal(emailStatus("temporary_failure", none), "verifying");
  const ok = emailRecords({ ...DOMAIN, status: "verified", records: DOMAIN.records!.map((r) => ({ ...r, status: r.record === "Tracking" || r.type === "CNAME" ? "pending" : "verified" })) });
  assert.deepEqual(checkSummary(ok), { spf: "pass", dkim: "pass" });
  assert.equal(emailStatus("partially_verified", ok), "verified", "optional records don't block sending");
  assert.equal(emailStatus("partially_verified", none), "verifying");
  const failed = emailRecords({ ...DOMAIN, records: DOMAIN.records!.map((r) => ({ ...r, status: r.record === "DKIM" ? "failed" : "verified" })) });
  assert.equal(checkSummary(failed).dkim, "fail");
});

test("DMARC: recommended on the organisational domain, p=none only", () => {
  const d = dmarcRecord("mail.shop.co.uk", false);
  assert.deepEqual([d.type, d.host, d.fqdn, d.value, d.required], ["TXT", "_dmarc", "_dmarc.shop.co.uk", "v=DMARC1; p=none;", false]);
  assert.ok(isDmarc('"v=DMARC1; p=reject; rua=mailto:x@y.z"'));
  assert.ok(!isDmarc("v=spf1 -all"));
});

test("From header pieces can't inject headers", () => {
  assert.equal(normaliseLocalPart("Hello"), "hello");
  assert.equal(normaliseLocalPart("no-reply.team"), "no-reply.team");
  for (const bad of ["a b", "a@b", "a..b", ".a", "a\r\nBcc:x", "", "x".repeat(70)]) assert.equal(normaliseLocalPart(bad), null, bad);
  assert.equal(normaliseFromName('Ann "Bakery" <x>\r\nBcc: y'), "Ann Bakery x Bcc y");
  assert.equal(normaliseFromName("   "), null);
  assert.equal(fromHeader("Ann's Bakery", "hello@ann.com"), "Ann's Bakery <hello@ann.com>");
  assert.equal(fromHeader(null, "hello@ann.com"), "hello@ann.com");
});

test("test email escapes the website name", () => {
  const m = testEmail({ websiteName: "<script>x</script>", domain: "ann.com", fromAddress: "hello@ann.com" });
  assert.ok(!m.html.includes("<script>"));
  assert.ok(m.text.includes("<script>"), "plain text is plain");
  assert.ok(m.subject.length <= 120);
});

test("domain errors are explained in plain English", () => {
  assert.match(createDomainError("conflict", "")!, /Another Resend team/);
  assert.match(createDomainError("quota", "")!, /limit/);
  assert.equal(createDomainError("unknown", "boom"), null);
});

// ── Workflow + MCP ──────────────────────────────────────────────────────────

test("configure_email runs when email is required, without approval, with time for DNS work", () => {
  const withEmail = inferSetupPlan({ siteType: "business", needsEmail: "yes", domain: "ann.com" } as never);
  assert.ok(stepsForPlan(withEmail).some((s) => s.key === "configure_email"));
  const def = STEP_DEFINITIONS.find((d) => d.key === "configure_email")!;
  assert.ok(!def.requiresApproval);
  assert.ok(def.timeoutMs >= 55_000);
});

test("Stage 7b: email tools live, none 'sensitive', verify is read-only", () => {
  assert.ok(MAGIC_MCP_LIVE_STAGE >= 7);
  const live = new Map(liveTools().map((t) => [t.name, t]));
  for (const n of ["magic_configure_email", "magic_verify_email_domain", "magic_send_test_email"]) assert.ok(live.has(n), n);
  assert.equal(live.get("magic_verify_email_domain")!.readOnly, true);
  assert.equal(live.get("magic_verify_email_domain")!.scope, "magic:read");
  assert.equal(live.get("magic_configure_email")!.scope, "magic:write");
  // From Stage 8a only the reviewed approval-gated tools are sensitive (see mcp-tools.test.ts).
  assert.ok(!MAGIC_TOOLS.some((t) => t.stage <= 7.5 && t.sensitivity === "sensitive"));
  assert.ok(!MAGIC_TOOLS.some((t) => t.family === "Email" && t.stage !== 7));
});

test("Resend API keys are redacted from logs", () => {
  const fake = ["re", "Z9".repeat(14)].join("_"); // built at runtime: no key-shaped literal in the repo
  assert.ok(!redactString(`key ${fake} here`).includes(fake));
});
