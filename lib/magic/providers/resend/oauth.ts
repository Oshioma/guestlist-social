// Resend OAuth 2.1 + PKCE for Magic Setup.
//
// Verified against resend.com/docs (2026-12-12):
//   * Authorize: GET https://api.resend.com/oauth/authorize with client_id,
//     response_type=code, redirect_uri, scope, state, code_challenge (S256).
//     The browser must open it (no prefetching); Resend's dashboard hosts the
//     consent screen. For an unverified https client an error may come back
//     as JSON on Resend's side instead of a redirect to us.
//   * Token: POST /oauth/token, form-encoded. Public clients send client_id
//     in the body; confidential ones send HTTP Basic (each part URL-encoded)
//     and must NOT also send client_secret in the body (invalid_request).
//   * Access tokens are ES256 JWTs valid for 900 s. Refresh tokens are opaque,
//     valid 60 days from last issue and ROTATE on every use. Replaying an old
//     refresh token fails with invalid_grant and revokes the whole grant, so
//     refreshes must be serialised and the new token stored before use.
//   * Revoke: POST /oauth/revoke {token, token_type_hint=refresh_token} with
//     the same client authentication; revoking the refresh token revokes the
//     grant.
//   * Which Resend team the grant belongs to isn't returned by any documented
//     endpoint. We read the access token's claims (unverified, display only)
//     and fall back to "Resend".

import { RESEND_API, RESEND_SCOPE, type ResendOAuthConfig } from "./config";

export function resendAuthorizeUrl(cfg: ResendOAuthConfig, args: { redirectUri: string; state: string; codeChallenge: string }): string {
  const u = new URL(`${RESEND_API}/oauth/authorize`);
  u.searchParams.set("client_id", cfg.clientId);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("redirect_uri", args.redirectUri);
  u.searchParams.set("scope", RESEND_SCOPE);
  u.searchParams.set("state", args.state);
  u.searchParams.set("code_challenge", args.codeChallenge);
  u.searchParams.set("code_challenge_method", "S256");
  return u.toString();
}

export type ResendTokenSet = {
  accessToken: string;
  refreshToken: string | null;
  accessExpiresAt: Date;
  scopes: string[];
};

export class ResendOAuthError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
  }
}

const DEFAULT_LIFETIME_S = 900;

export function parseResendToken(body: Record<string, unknown>, now = Date.now()): ResendTokenSet {
  if (typeof body.error === "string") {
    throw new ResendOAuthError(body.error, typeof body.error_description === "string" ? body.error_description : body.error);
  }
  if (typeof body.access_token !== "string" || !body.access_token) throw new ResendOAuthError("invalid_response", "Resend returned no access token.");
  const raw = typeof body.expires_in === "number" ? body.expires_in : typeof body.expires_in === "string" ? Number(body.expires_in) : NaN;
  const secs = Number.isFinite(raw) && raw >= 60 && raw <= 24 * 3600 ? raw : DEFAULT_LIFETIME_S;
  return {
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : null,
    accessExpiresAt: new Date(now + secs * 1000),
    scopes: typeof body.scope === "string" ? body.scope.split(/\s+/).filter(Boolean).slice(0, 10) : [],
  };
}

function clientAuth(cfg: ResendOAuthConfig, params: Record<string, string>): { headers: Record<string, string>; body: URLSearchParams } {
  if (cfg.clientSecret) {
    const basic = Buffer.from(`${encodeURIComponent(cfg.clientId)}:${encodeURIComponent(cfg.clientSecret)}`).toString("base64");
    return { headers: { Authorization: `Basic ${basic}` }, body: new URLSearchParams(params) };
  }
  return { headers: {}, body: new URLSearchParams({ ...params, client_id: cfg.clientId }) };
}

async function tokenRequest(cfg: ResendOAuthConfig, params: Record<string, string>, fetchImpl: typeof fetch = fetch): Promise<ResendTokenSet> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const auth = clientAuth(cfg, params);
    const res = await fetchImpl(`${RESEND_API}/oauth/token`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "Magic-Setup", ...auth.headers },
      body: auth.body,
      signal: ctrl.signal,
      redirect: "error",
      cache: "no-store",
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const code = typeof body.error === "string" ? body.error : `http_${res.status}`;
      const msg = typeof body.error_description === "string" ? body.error_description : "Resend's sign-in service returned an error.";
      throw new ResendOAuthError(code, msg.slice(0, 300));
    }
    return parseResendToken(body);
  } catch (e) {
    if (e instanceof ResendOAuthError) throw e;
    throw new ResendOAuthError("unavailable", "Couldn't reach Resend's sign-in service.");
  } finally {
    clearTimeout(t);
  }
}

export function exchangeResendCode(cfg: ResendOAuthConfig, args: { code: string; redirectUri: string; codeVerifier: string }, fetchImpl?: typeof fetch): Promise<ResendTokenSet> {
  return tokenRequest(cfg, { grant_type: "authorization_code", code: args.code, redirect_uri: args.redirectUri, code_verifier: args.codeVerifier }, fetchImpl);
}

/** Rotates the refresh token: the caller MUST store the returned one before doing anything else. */
export function refreshResendToken(cfg: ResendOAuthConfig, refreshToken: string, fetchImpl?: typeof fetch): Promise<ResendTokenSet> {
  return tokenRequest(cfg, { grant_type: "refresh_token", refresh_token: refreshToken }, fetchImpl);
}

/** A refresh failure that means the grant is gone (reconnect), not a passing outage. */
export function isDeadGrant(e: unknown): boolean {
  return e instanceof ResendOAuthError && (e.code === "invalid_grant" || e.code === "invalid_client" || e.code === "unauthorized_client" || e.code === "invalid_scope");
}

/** Revoke the grant (best effort). */
export async function revokeResendGrant(cfg: ResendOAuthConfig, refreshToken: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const auth = clientAuth(cfg, { token: refreshToken, token_type_hint: "refresh_token" });
    const res = await fetchImpl(`${RESEND_API}/oauth/revoke`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "Magic-Setup", ...auth.headers },
      body: auth.body,
      redirect: "error",
      cache: "no-store",
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Read (NOT verify) a JWT's payload. Only used to label the connection with
 * a stable id when the token carries one; never for authorisation.
 */
export function peekJwtClaims(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[1].length > 4096) return null;
  try {
    const json = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return json && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const ID_RE = /^[A-Za-z0-9_:.-]{1,100}$/;

/** A stable id for the Resend team behind a token, if its claims carry one (unverified). */
export function resendTeamHint(accessToken: string): string | null {
  const c = peekJwtClaims(accessToken);
  if (!c) return null;
  for (const k of ["team_id", "teamId", "team", "org_id", "sub"]) {
    const v = c[k];
    if (typeof v === "string" && ID_RE.test(v)) return v;
  }
  return null;
}
