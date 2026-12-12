// Supabase OAuth (Management API) for Magic's registered OAuth app.
//
// Verified against supabase.com/docs (2026-12-12):
//   * Authorize: https://api.supabase.com/v1/oauth/authorize with client_id,
//     redirect_uri, response_type=code, state, PKCE S256. `scope` is
//     deprecated: scopes are fixed when the OAuth app is created. The user
//     picks ONE organization on the consent screen (organization_slug only
//     pre-selects it).
//   * Token: POST /v1/oauth/token, form-encoded. The integration guide sends
//     client credentials as HTTP Basic ("as per OAuth 2.0 spec"); the API
//     reference lists them as body fields. We send Basic (the spec's preferred
//     method) and retry once with body credentials only if Supabase answers
//     invalid_client, which is checked before the code is used.
//   * Response: access_token, refresh_token, expires_in, token_type,
//     project_refs (null = every project in the organization). Access tokens
//     are "short-lived"; their exact lifetime and whether refresh tokens rotate
//     are NOT documented, so we honour expires_in and always store a newly
//     returned refresh token.
//   * Revoke (experimental): POST /v1/oauth/revoke {client_id, client_secret,
//     refresh_token} → 204.

import { SUPABASE_API, type SupabaseOAuthConfig } from "./config";

export function supabaseAuthorizeUrl(cfg: SupabaseOAuthConfig, args: { redirectUri: string; state: string; codeChallenge: string }): string {
  const u = new URL(`${SUPABASE_API}/v1/oauth/authorize`);
  u.searchParams.set("client_id", cfg.clientId);
  u.searchParams.set("redirect_uri", args.redirectUri);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("state", args.state);
  u.searchParams.set("code_challenge", args.codeChallenge);
  u.searchParams.set("code_challenge_method", "S256");
  return u.toString();
}

export type SupabaseTokenSet = {
  accessToken: string;
  refreshToken: string | null;
  accessExpiresAt: Date;
  /** null = the grant covers every project in the organization. */
  projectRefs: string[] | null;
};

export class SupabaseOAuthError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
  }
}

/** Lifetime to assume when Supabase sends no usable expires_in. Conservative: renew early rather than fail. */
const FALLBACK_LIFETIME_S = 50 * 60;

export function parseSupabaseToken(body: Record<string, unknown>, now = Date.now()): SupabaseTokenSet {
  if (typeof body.error === "string") {
    throw new SupabaseOAuthError(body.error, typeof body.error_description === "string" ? body.error_description : body.error);
  }
  if (typeof body.access_token !== "string" || !body.access_token) throw new SupabaseOAuthError("invalid_response", "Supabase returned no access token.");
  const raw = typeof body.expires_in === "number" ? body.expires_in : typeof body.expires_in === "string" ? Number(body.expires_in) : NaN;
  // Reject nonsense (negative, absurdly long) and fall back.
  const secs = Number.isFinite(raw) && raw > 60 && raw <= 30 * 24 * 3600 ? raw : FALLBACK_LIFETIME_S;
  const refs = Array.isArray(body.project_refs) ? body.project_refs.filter((r): r is string => typeof r === "string" && /^[a-z0-9]{20}$/.test(r)) : null;
  return {
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : null,
    accessExpiresAt: new Date(now + secs * 1000),
    projectRefs: refs,
  };
}

async function tokenRequest(cfg: SupabaseOAuthConfig, params: Record<string, string>, fetchImpl: typeof fetch = fetch): Promise<SupabaseTokenSet> {
  const attempt = async (basic: boolean) => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 15_000);
    try {
      const res = await fetchImpl(`${SUPABASE_API}/v1/oauth/token`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
          ...(basic ? { Authorization: `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString("base64")}` } : {}),
        },
        body: new URLSearchParams(basic ? params : { ...params, client_id: cfg.clientId, client_secret: cfg.clientSecret }),
        signal: ctrl.signal,
        redirect: "error",
        cache: "no-store",
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        const code = typeof body.error === "string" ? body.error : `http_${res.status}`;
        const msg = typeof body.error_description === "string" ? body.error_description : typeof body.message === "string" ? body.message : "Supabase's sign-in service returned an error.";
        throw new SupabaseOAuthError(code, msg.slice(0, 300));
      }
      return parseSupabaseToken(body);
    } catch (e) {
      if (e instanceof SupabaseOAuthError) throw e;
      throw new SupabaseOAuthError("unavailable", "Couldn't reach Supabase's sign-in service.");
    } finally {
      clearTimeout(t);
    }
  };
  try {
    return await attempt(true);
  } catch (e) {
    // invalid_client is decided before the code or refresh token is looked at, so one retry is safe.
    if (e instanceof SupabaseOAuthError && e.code === "invalid_client") return attempt(false);
    throw e;
  }
}

export function exchangeSupabaseCode(
  cfg: SupabaseOAuthConfig,
  args: { code: string; redirectUri: string; codeVerifier: string },
  fetchImpl?: typeof fetch
): Promise<SupabaseTokenSet> {
  return tokenRequest(cfg, { grant_type: "authorization_code", code: args.code, redirect_uri: args.redirectUri, code_verifier: args.codeVerifier }, fetchImpl);
}

export function refreshSupabaseToken(cfg: SupabaseOAuthConfig, refreshToken: string, fetchImpl?: typeof fetch): Promise<SupabaseTokenSet> {
  return tokenRequest(cfg, { grant_type: "refresh_token", refresh_token: refreshToken }, fetchImpl);
}

/** Revoke the grant (Supabase marks this endpoint experimental). Best effort. */
export async function revokeSupabaseGrant(cfg: SupabaseOAuthConfig, refreshToken: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(`${SUPABASE_API}/v1/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ client_id: cfg.clientId, client_secret: cfg.clientSecret, refresh_token: refreshToken }),
      redirect: "error",
      cache: "no-store",
    });
    return res.status === 204 || res.status === 200 || res.status === 404;
  } catch {
    return false;
  }
}
