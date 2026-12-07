import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
  authorizationServerMetadata,
  authorizationServerMetadataUrl,
  checkAuthorizeParams,
  cleanClientName,
  grantableScopes,
  hasScope,
  isClaudeRedirect,
  looksLikeToken,
  narrowScope,
  parseScope,
  protectedResourceMetadata,
  protectedResourceMetadataUrl,
  readAuthorizeParams,
  redirectUriAllowed,
  resourceMatches,
  resourceUrl,
  validateRedirectUri,
  validateRegistration,
  verifyPkce,
  wwwAuthenticate,
} from "@/lib/magic/mcp/oauth";
import { redactString, REDACTED } from "@/lib/magic/redact";

const ORIGIN = "https://guestlistsocial.com";

test("discovery URLs insert the well-known segment before the path", () => {
  assert.equal(protectedResourceMetadataUrl(ORIGIN), "https://guestlistsocial.com/.well-known/oauth-protected-resource/api/magic/mcp");
  assert.equal(authorizationServerMetadataUrl(ORIGIN), "https://guestlistsocial.com/.well-known/oauth-authorization-server/api/magic/oauth");
  const prm = protectedResourceMetadata(ORIGIN);
  assert.equal(prm.resource, "https://guestlistsocial.com/api/magic/mcp");
  assert.deepEqual(prm.authorization_servers, ["https://guestlistsocial.com/api/magic/oauth"]);
  const as = authorizationServerMetadata(ORIGIN);
  assert.equal(as.issuer, prm.authorization_servers[0]);
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  assert.ok(as.registration_endpoint.startsWith(as.issuer));
  // CIMD is deliberately not advertised (SSRF surface); Claude falls back to DCR.
  assert.equal((as as Record<string, unknown>).client_id_metadata_document_supported, undefined);
});

test("WWW-Authenticate points at the resource metadata", () => {
  const plain = wwwAuthenticate(ORIGIN);
  assert.match(plain, /^Bearer /);
  assert.ok(plain.includes(`resource_metadata="${protectedResourceMetadataUrl(ORIGIN)}"`));
  const bad = wwwAuthenticate(ORIGIN, { error: "invalid_token", description: 'bad "token"' });
  assert.ok(bad.includes('error="invalid_token"'));
  assert.ok(!bad.includes('"token"'), "quotes in descriptions are stripped");
});

test("scopes: default, unknown dropped, read always present, role caps write", () => {
  assert.deepEqual(parseScope(undefined), ["magic:read", "magic:write"]);
  assert.deepEqual(parseScope("magic:write openid admin"), ["magic:read", "magic:write"]);
  assert.deepEqual(parseScope("magic:read"), ["magic:read"]);
  assert.deepEqual(parseScope("unknown"), ["magic:read"]);
  assert.deepEqual(grantableScopes(["magic:read", "magic:write"], false), ["magic:read"]);
  assert.equal(narrowScope("magic:read magic:write", "magic:read"), "magic:read");
  assert.equal(narrowScope("magic:read", "magic:read magic:write"), null, "refresh can't widen");
  assert.equal(narrowScope("magic:read magic:write", undefined), "magic:read magic:write");
  assert.ok(hasScope("magic:read magic:write", "magic:write"));
  assert.ok(!hasScope("magic:read", "magic:write"));
});

test("PKCE S256 verifies only the matching verifier", () => {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  assert.ok(verifyPkce(verifier, challenge));
  assert.ok(!verifyPkce(verifier + "x", challenge));
  assert.ok(!verifyPkce("short", challenge));
  assert.ok(!verifyPkce(undefined, challenge));
  // `plain` would be verifier === challenge; it must not pass.
  assert.ok(!verifyPkce(verifier, verifier));
});

test("authorize params: S256 required, resource must be ours", () => {
  const challenge = createHash("sha256").update("v".repeat(43)).digest("base64url");
  const base = readAuthorizeParams((k) =>
    ({ response_type: "code", client_id: "c", redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_challenge: challenge, code_challenge_method: "S256", state: "s" } as Record<string, string>)[k]
  );
  const res = resourceUrl(ORIGIN);
  assert.equal(checkAuthorizeParams(base, res), null);
  assert.equal(checkAuthorizeParams({ ...base, resource: res + "/" }, res), null);
  assert.equal(checkAuthorizeParams({ ...base, resource: "https://evil.example/mcp" }, res)?.error, "invalid_target");
  assert.equal(checkAuthorizeParams({ ...base, codeChallengeMethod: "plain" }, res)?.error, "invalid_request");
  assert.equal(checkAuthorizeParams({ ...base, codeChallenge: null }, res)?.error, "invalid_request");
  assert.equal(checkAuthorizeParams({ ...base, responseType: "token" }, res)?.error, "unsupported_response_type");
  assert.ok(resourceMatches("https://a.test/api/magic/mcp/", "https://a.test/api/magic/mcp"));
  assert.ok(!resourceMatches("https://a.test/api/magic/mcp2", "https://a.test/api/magic/mcp"));
});

test("redirect URIs: https or loopback http only, no fragments or credentials", () => {
  assert.ok(validateRedirectUri("https://claude.ai/api/mcp/auth_callback"));
  assert.ok(validateRedirectUri("http://localhost:6274/oauth/callback"));
  assert.ok(validateRedirectUri("http://127.0.0.1/cb"));
  assert.equal(validateRedirectUri("http://example.com/cb"), null);
  assert.equal(validateRedirectUri("https://claude.ai/cb#frag"), null);
  assert.equal(validateRedirectUri("https://user:pw@claude.ai/cb"), null);
  assert.equal(validateRedirectUri("myapp://callback"), null);
  assert.equal(validateRedirectUri("javascript:alert(1)"), null);
  assert.ok(isClaudeRedirect("https://claude.ai/api/mcp/auth_callback"));
  assert.ok(!isClaudeRedirect("https://claude.ai.evil.example/cb"));
  assert.ok(!isClaudeRedirect("http://claude.ai/cb"));
});

test("redirect matching is exact, except loopback ports", () => {
  const reg = ["https://claude.ai/api/mcp/auth_callback", "http://localhost:3000/cb"];
  assert.ok(redirectUriAllowed(reg, "https://claude.ai/api/mcp/auth_callback"));
  assert.ok(!redirectUriAllowed(reg, "https://claude.ai/api/mcp/auth_callback?x=1"));
  assert.ok(!redirectUriAllowed(reg, "https://claude.ai/api/mcp/other"));
  assert.ok(redirectUriAllowed(reg, "http://localhost:51234/cb"));
  assert.ok(!redirectUriAllowed(reg, "http://localhost:51234/other"));
  assert.ok(!redirectUriAllowed(reg, "https://localhost:3000/cb"));
});

test("dynamic registration validates metadata", () => {
  const ok = validateRegistration({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], client_name: "Claude", token_endpoint_auth_method: "none" });
  assert.ok(ok.ok && ok.value.authMethod === "none" && ok.value.clientName === "Claude");
  const dflt = validateRegistration({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
  assert.ok(dflt.ok && dflt.value.grantTypes.includes("refresh_token"));
  assert.equal(validateRegistration({}).ok, false);
  const bad = validateRegistration({ redirect_uris: ["http://evil.example/cb"] });
  assert.ok(!bad.ok && bad.error === "invalid_redirect_uri");
  const implicit = validateRegistration({ redirect_uris: ["https://a.test/cb"], grant_types: ["implicit"] });
  assert.ok(!implicit.ok && implicit.error === "invalid_client_metadata");
  const tokenResp = validateRegistration({ redirect_uris: ["https://a.test/cb"], response_types: ["token"] });
  assert.ok(!tokenResp.ok);
  const tooMany = validateRegistration({ redirect_uris: Array.from({ length: 11 }, (_, i) => `https://a.test/${i}`) });
  assert.ok(!tooMany.ok);
});

test("client names can't spoof the consent screen", () => {
  assert.equal(cleanClientName("Cl‮aude​"), "Claude");
  assert.equal(cleanClientName(""), "MCP client");
  assert.equal(cleanClientName(42), "MCP client");
  assert.equal(cleanClientName("x".repeat(200)).length, 80);
});

test("token formats are recognised and redacted", () => {
  const at = "mgc_at_" + randomBytes(32).toString("base64url");
  assert.ok(looksLikeToken(at, "access"));
  assert.ok(!looksLikeToken(at, "refresh"));
  assert.ok(!looksLikeToken("mgc_at_short", "access"));
  assert.ok(!looksLikeToken("mgc_at_" + "a".repeat(40) + "!", "access"));
  assert.equal(redactString(`token ${at} here`), `token ${REDACTED} here`);
  assert.ok(!redactString("mgc_rt_" + "b".repeat(43)).includes("bbbb"));
});
