// GitHub App user authorisation (web flow with PKCE) and installation URLs.
//
// Verified against docs.github.com (2026-12-07):
//   * /login/oauth/authorize supports code_challenge with S256 only;
//     code_verifier is required on exchange only if a challenge was sent.
//   * Expiring user tokens: 8 h access, 6-month single-use refresh token;
//     using a refresh token kills it and the old access token.
//   * The install flow (/apps/<slug>/installations/new) redirects to the
//     callback with `code` + `installation_id`; `state` passthrough is not
//     documented, so the callback never trusts an install return without a
//     valid state (see app/api/magic/oauth/[provider]/callback).

import { GITHUB_WEB, type GithubConfig } from "./config";

export function authorizeUrl(cfg: GithubConfig, args: { redirectUri: string; state: string; codeChallenge: string }): string {
  const u = new URL(`${GITHUB_WEB}/login/oauth/authorize`);
  u.searchParams.set("client_id", cfg.clientId);
  u.searchParams.set("redirect_uri", args.redirectUri);
  u.searchParams.set("state", args.state);
  u.searchParams.set("code_challenge", args.codeChallenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("allow_signup", "true");
  return u.toString();
}

/** Install (or change repository access for) the app. `state` is sent but GitHub may not return it. */
export function installUrl(cfg: GithubConfig, state?: string): string {
  const u = new URL(`${GITHUB_WEB}/apps/${encodeURIComponent(cfg.slug)}/installations/new`);
  if (state) u.searchParams.set("state", state);
  return u.toString();
}

export type GithubTokenSet = {
  accessToken: string;
  refreshToken: string | null;
  accessExpiresAt: Date | null;
  refreshExpiresAt: Date | null;
};

export class GithubOAuthError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
  }
}

/** Parse GitHub's token endpoint JSON (it answers 200 with an `error` field on failure). */
export function parseTokenResponse(body: Record<string, unknown>, now = Date.now()): GithubTokenSet {
  if (typeof body.error === "string") {
    throw new GithubOAuthError(body.error, typeof body.error_description === "string" ? body.error_description : body.error);
  }
  if (typeof body.access_token !== "string" || !body.access_token) throw new GithubOAuthError("invalid_response", "GitHub returned no access token.");
  const secs = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v ? Number(v) : NaN);
  const exp = secs(body.expires_in);
  const rexp = secs(body.refresh_token_expires_in);
  return {
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : null,
    accessExpiresAt: Number.isFinite(exp) ? new Date(now + exp * 1000) : null,
    refreshExpiresAt: Number.isFinite(rexp) ? new Date(now + rexp * 1000) : null,
  };
}

async function tokenRequest(params: Record<string, string>, fetchImpl: typeof fetch = fetch): Promise<GithubTokenSet> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const res = await fetchImpl(`${GITHUB_WEB}/login/oauth/access_token`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "Magic-Setup" },
      body: new URLSearchParams(params),
      signal: ctrl.signal,
      redirect: "error",
      cache: "no-store",
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok && typeof body.error !== "string") throw new GithubOAuthError("http_" + res.status, "GitHub's sign-in service returned an error.");
    return parseTokenResponse(body);
  } catch (e) {
    if (e instanceof GithubOAuthError) throw e;
    throw new GithubOAuthError("unavailable", "Couldn't reach GitHub's sign-in service.");
  } finally {
    clearTimeout(t);
  }
}

export function exchangeCode(
  cfg: GithubConfig,
  args: { code: string; redirectUri: string; codeVerifier?: string | null },
  fetchImpl?: typeof fetch
): Promise<GithubTokenSet> {
  return tokenRequest(
    {
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      code: args.code,
      redirect_uri: args.redirectUri,
      ...(args.codeVerifier ? { code_verifier: args.codeVerifier } : {}),
    },
    fetchImpl
  );
}

export function refreshAccessToken(cfg: GithubConfig, refreshToken: string, fetchImpl?: typeof fetch): Promise<GithubTokenSet> {
  return tokenRequest(
    { client_id: cfg.clientId, client_secret: cfg.clientSecret, grant_type: "refresh_token", refresh_token: refreshToken },
    fetchImpl
  );
}

/** Revoke one user token: DELETE /applications/{client_id}/token with Basic client auth. Best effort. */
export async function revokeUserToken(cfg: GithubConfig, accessToken: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(`https://api.github.com/applications/${encodeURIComponent(cfg.clientId)}/token`, {
      method: "DELETE",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString("base64")}`,
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "Magic-Setup",
      },
      body: JSON.stringify({ access_token: accessToken }),
      redirect: "error",
      cache: "no-store",
    });
    return res.status === 204 || res.status === 404;
  } catch {
    return false;
  }
}
