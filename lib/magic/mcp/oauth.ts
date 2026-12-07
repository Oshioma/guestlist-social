// OAuth 2.1 rules for Magic's MCP authorization server, as pure functions so
// they can be unit-tested without a database or a running server.
//
// Spec targets (see docs/magic/PROVIDER_CAPABILITIES.md):
//   * MCP authorization 2025-11-25 (also served to 2025-06-18 / 2025-03-26 clients)
//   * RFC 9728 protected-resource metadata, RFC 8414 authorization-server
//     metadata, RFC 7591 dynamic client registration, RFC 7636 PKCE (S256
//     only), RFC 8707 resource indicators, RFC 7009 revocation, RFC 9207 `iss`.

import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";

// ── Paths ───────────────────────────────────────────────────────────────────

export const MCP_PATH = "/api/magic/mcp";
/** The issuer has a path so Magic never claims the whole domain's OAuth metadata. */
export const ISSUER_PATH = "/api/magic/oauth";
export const AUTHORIZE_PATH = "/magic/oauth/authorize";

export function resourceUrl(origin: string): string {
  return `${origin}${MCP_PATH}`;
}
export function issuerUrl(origin: string): string {
  return `${origin}${ISSUER_PATH}`;
}
/** RFC 9728 §3.1: the well-known segment goes between host and path. */
export function protectedResourceMetadataUrl(origin: string): string {
  return `${origin}/.well-known/oauth-protected-resource${MCP_PATH}`;
}
/** RFC 8414 §3.1: same insertion rule for an issuer with a path. */
export function authorizationServerMetadataUrl(origin: string): string {
  return `${origin}/.well-known/oauth-authorization-server${ISSUER_PATH}`;
}

// ── Lifetimes ───────────────────────────────────────────────────────────────

export const ACCESS_TOKEN_TTL_S = 60 * 60; // 1 hour
export const REFRESH_TOKEN_TTL_S = 30 * 24 * 60 * 60; // 30 days
export const AUTH_CODE_TTL_S = 5 * 60; // 5 minutes

// ── Token formats ───────────────────────────────────────────────────────────
// Prefixes make tokens recognisable for secret scanning and redaction.

export const TOKEN_PREFIX = {
  access: "mgc_at_",
  refresh: "mgc_rt_",
  code: "mgc_ac_",
  client: "mgc_client_",
  clientSecret: "mgc_cs_",
} as const;

const TOKEN_BODY = /^[A-Za-z0-9_-]{32,128}$/;

export function looksLikeToken(value: string, kind: keyof typeof TOKEN_PREFIX): boolean {
  const prefix = TOKEN_PREFIX[kind];
  return value.startsWith(prefix) && TOKEN_BODY.test(value.slice(prefix.length));
}

// ── Scopes ──────────────────────────────────────────────────────────────────

export const SCOPES = {
  "magic:read": "See your websites, their setup progress and activity",
  "magic:write": "Create websites and update their setup answers and notes",
} as const;
export type MagicScope = keyof typeof SCOPES;
export const ALL_SCOPES = Object.keys(SCOPES) as MagicScope[];
export const DEFAULT_SCOPE: MagicScope[] = ["magic:read", "magic:write"];

/**
 * Parse a space-delimited scope string. Unknown scopes are dropped (RFC 6749
 * §3.3 lets the server issue fewer scopes than asked); an empty request means
 * the default. Read is always included: nothing works without it.
 */
export function parseScope(raw: string | null | undefined): MagicScope[] {
  const asked = (raw ?? "").split(/\s+/).filter(Boolean);
  const known = asked.filter((s): s is MagicScope => s in SCOPES);
  const set = new Set<MagicScope>(asked.length === 0 ? DEFAULT_SCOPE : known);
  set.add("magic:read");
  return ALL_SCOPES.filter((s) => set.has(s));
}

/** Scopes a user may grant, given their workspace role. */
export function grantableScopes(requested: MagicScope[], canWrite: boolean): MagicScope[] {
  return requested.filter((s) => s !== "magic:write" || canWrite);
}

export function formatScope(scopes: MagicScope[]): string {
  return scopes.join(" ");
}

/** For refresh down-scoping: the result may only narrow the original grant. */
export function narrowScope(original: string, requested: string | null | undefined): string | null {
  const orig = new Set(original.split(" ").filter(Boolean));
  if (!requested) return original;
  const asked = requested.split(/\s+/).filter(Boolean);
  if (asked.some((s) => !orig.has(s))) return null;
  return ALL_SCOPES.filter((s) => asked.includes(s)).join(" ");
}

export function hasScope(scope: string, needed: MagicScope): boolean {
  return scope.split(" ").includes(needed);
}

// ── Resource indicators (RFC 8707) ──────────────────────────────────────────

/** Compare a client-supplied resource to ours, ignoring one trailing slash. */
export function resourceMatches(supplied: string | null | undefined, expected: string): boolean {
  if (!supplied) return false;
  const strip = (s: string) => (s.endsWith("/") ? s.slice(0, -1) : s);
  return strip(supplied) === strip(expected);
}

// ── PKCE (RFC 7636) ─────────────────────────────────────────────────────────

const PKCE_VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

export function isValidChallenge(challenge: string | null | undefined): challenge is string {
  return !!challenge && PKCE_CHALLENGE.test(challenge);
}

export function verifyPkce(verifier: string | null | undefined, challenge: string): boolean {
  if (!verifier || !PKCE_VERIFIER.test(verifier)) return false;
  const computed = createHash("sha256").update(verifier, "ascii").digest("base64url");
  const a = Buffer.from(computed);
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ── Redirect URIs ───────────────────────────────────────────────────────────

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Accepted redirect URIs: https anywhere, or http on a loopback host (desktop
 * MCP clients such as Claude Code listen on localhost). No fragments, no
 * credentials, no custom schemes that could be hijacked by another app.
 */
export function validateRedirectUri(raw: string): string | null {
  if (typeof raw !== "string" || raw.length > 500) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.hash || u.username || u.password) return null;
  if (u.protocol === "https:") return raw;
  if (u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname)) return raw;
  return null;
}

/** Exact string match (OAuth 2.1 §4.1.3), except loopback ports may vary (RFC 8252 §7.3). */
export function redirectUriAllowed(registered: string[], supplied: string): boolean {
  if (registered.includes(supplied)) return true;
  let s: URL;
  try {
    s = new URL(supplied);
  } catch {
    return false;
  }
  if (s.protocol !== "http:" || !LOOPBACK_HOSTS.has(s.hostname)) return false;
  return registered.some((r) => {
    try {
      const u = new URL(r);
      return (
        u.protocol === "http:" &&
        u.hostname === s.hostname &&
        u.pathname === s.pathname &&
        u.search === s.search
      );
    } catch {
      return false;
    }
  });
}

export function redirectHost(uri: string): string {
  try {
    return new URL(uri).host;
  } catch {
    return "unknown";
  }
}

/** Claude's own connector callback hosts. Shown as "Claude" on the consent screen. */
const CLAUDE_HOSTS = new Set(["claude.ai", "claude.com"]);
export function isClaudeRedirect(uri: string): boolean {
  try {
    const u = new URL(uri);
    return u.protocol === "https:" && CLAUDE_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

// ── Dynamic client registration (RFC 7591) ──────────────────────────────────

// Strip control and bidi-override characters so a client name can't spoof the
// consent screen.
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;
export function cleanClientName(raw: unknown): string {
  const s = typeof raw === "string" ? raw.replace(UNSAFE_CHARS, "").trim() : "";
  return (s || "MCP client").slice(0, 80);
}

export const registrationSchema = z.object({
  redirect_uris: z.array(z.string()).min(1).max(10),
  client_name: z.unknown().optional(),
  token_endpoint_auth_method: z.enum(["none", "client_secret_post", "client_secret_basic"]).optional(),
  grant_types: z.array(z.string()).max(10).optional(),
  response_types: z.array(z.string()).max(5).optional(),
  scope: z.string().max(200).optional(),
  client_uri: z.string().max(500).optional(),
  software_id: z.string().max(200).optional(),
  software_version: z.string().max(100).optional(),
});

export type ValidRegistration = {
  redirectUris: string[];
  clientName: string;
  authMethod: "none" | "client_secret_post" | "client_secret_basic";
  grantTypes: string[];
  clientUri: string | null;
  softwareId: string | null;
  softwareVersion: string | null;
};

export type RegistrationResult =
  | { ok: true; value: ValidRegistration }
  | { ok: false; error: "invalid_redirect_uri" | "invalid_client_metadata"; description: string };

export function validateRegistration(body: unknown): RegistrationResult {
  const parsed = registrationSchema.safeParse(body);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const field = first?.path.join(".") || "request";
    if (field.startsWith("redirect_uris")) {
      return { ok: false, error: "invalid_redirect_uri", description: "redirect_uris must be a list of 1–10 URLs." };
    }
    return { ok: false, error: "invalid_client_metadata", description: `Invalid ${field}.` };
  }
  const d = parsed.data;
  const uris: string[] = [];
  for (const raw of d.redirect_uris) {
    const ok = validateRedirectUri(raw);
    if (!ok) {
      return {
        ok: false,
        error: "invalid_redirect_uri",
        description: "Each redirect URI must be https, or http on localhost, with no fragment.",
      };
    }
    if (!uris.includes(ok)) uris.push(ok);
  }
  const grantTypes = d.grant_types ?? ["authorization_code", "refresh_token"];
  if (!grantTypes.includes("authorization_code") || grantTypes.some((g) => g !== "authorization_code" && g !== "refresh_token")) {
    return { ok: false, error: "invalid_client_metadata", description: "Only authorization_code and refresh_token grants are supported." };
  }
  if (d.response_types && (d.response_types.length !== 1 || d.response_types[0] !== "code")) {
    return { ok: false, error: "invalid_client_metadata", description: "Only the code response type is supported." };
  }
  let clientUri: string | null = null;
  if (d.client_uri) {
    try {
      const u = new URL(d.client_uri);
      if (u.protocol === "https:") clientUri = u.toString();
    } catch {
      /* ignore an unusable client_uri rather than failing registration */
    }
  }
  return {
    ok: true,
    value: {
      redirectUris: uris,
      clientName: cleanClientName(d.client_name),
      authMethod: d.token_endpoint_auth_method ?? "none",
      grantTypes,
      clientUri,
      softwareId: d.software_id ?? null,
      softwareVersion: d.software_version ?? null,
    },
  };
}

// ── Authorization request ───────────────────────────────────────────────────

export type AuthorizeParams = {
  responseType: string | null;
  clientId: string | null;
  redirectUri: string | null;
  codeChallenge: string | null;
  codeChallengeMethod: string | null;
  state: string | null;
  scope: string | null;
  resource: string | null;
};

export function readAuthorizeParams(get: (k: string) => string | null | undefined): AuthorizeParams {
  const v = (k: string) => {
    const x = get(k);
    return typeof x === "string" && x.length <= 2048 ? x : null;
  };
  return {
    responseType: v("response_type"),
    clientId: v("client_id"),
    redirectUri: v("redirect_uri"),
    codeChallenge: v("code_challenge"),
    codeChallengeMethod: v("code_challenge_method"),
    state: v("state"),
    scope: v("scope"),
    resource: v("resource"),
  };
}

/**
 * Errors after the client and redirect URI are verified go back to the client
 * by redirect. This checks those "redirectable" rules.
 */
export function checkAuthorizeParams(
  p: AuthorizeParams,
  expectedResource: string
): { error: string; description: string } | null {
  if (p.responseType !== "code") return { error: "unsupported_response_type", description: "response_type must be code." };
  if (p.codeChallengeMethod !== "S256") return { error: "invalid_request", description: "PKCE with S256 is required." };
  if (!isValidChallenge(p.codeChallenge)) return { error: "invalid_request", description: "code_challenge is missing or malformed." };
  // RFC 8707: optional for older clients; if present it must be this server.
  if (p.resource && !resourceMatches(p.resource, expectedResource)) {
    return { error: "invalid_target", description: "This authorization server only issues tokens for Magic Setup." };
  }
  return null;
}

export function buildRedirect(
  redirectUri: string,
  params: Record<string, string | null | undefined>
): string {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v);
  return u.toString();
}

// ── Metadata documents ──────────────────────────────────────────────────────

export function protectedResourceMetadata(origin: string) {
  return {
    resource: resourceUrl(origin),
    authorization_servers: [issuerUrl(origin)],
    scopes_supported: ALL_SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: "Magic Setup",
    resource_documentation: `${origin}/magic/help`,
  };
}

export function authorizationServerMetadata(origin: string) {
  const issuer = issuerUrl(origin);
  return {
    issuer,
    authorization_endpoint: `${origin}${AUTHORIZE_PATH}`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    revocation_endpoint: `${issuer}/revoke`,
    scopes_supported: ALL_SCOPES,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${origin}/magic/help`,
  };
}

/** RFC 6750 §3 challenge for a 401/403 from the MCP endpoint. */
export function wwwAuthenticate(
  origin: string,
  err?: { error: "invalid_token" | "insufficient_scope"; description: string; scope?: string }
): string {
  const parts = [`resource_metadata="${protectedResourceMetadataUrl(origin)}"`];
  if (err) {
    parts.unshift(`error="${err.error}"`, `error_description="${err.description.replace(/["\\]/g, "")}"`);
    if (err.scope) parts.push(`scope="${err.scope}"`);
  } else {
    parts.push(`scope="${formatScope(DEFAULT_SCOPE)}"`);
  }
  return `Bearer ${parts.join(", ")}`;
}
