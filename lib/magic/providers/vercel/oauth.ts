// Vercel Integration install + token handling.
//
// Verified against vercel.com/docs (2026-12-12):
//   * Install link: https://vercel.com/integrations/<slug>/new. In the
//     "external" flow (started from our site) the redirect URL receives code,
//     configurationId (icfg_…), teamId (only for a team), next, state, source.
//     Installs started from Vercel's marketplace carry NO state, so Magic never
//     binds those to an account (see the callback route).
//   * Exchange the code once, within 30 minutes, at POST
//     https://api.vercel.com/v2/oauth/access_token (client_id, client_secret,
//     code, redirect_uri). Keep installation_id + team_id; don't keep the token.
//   * Short-lived tokens: same endpoint, grant_type=client_credentials,
//     installation_id=icfg_…, HTTP Basic client auth (not both Basic and body).
//     They last 1 hour; there are no refresh tokens.
//   * Team installs: append ?teamId= to every API call.

import { VERCEL_API, VERCEL_WEB, type VercelConfig } from "./config";

export function vercelInstallUrl(cfg: VercelConfig, state?: string): string {
  const u = new URL(`${VERCEL_WEB}/integrations/${encodeURIComponent(cfg.slug)}/new`);
  if (state) u.searchParams.set("state", state);
  return u.toString();
}

export class VercelOAuthError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
  }
}

export type VercelInstallation = {
  installationId: string;
  teamId: string | null;
  userId: string | null;
  /** Install-time token: used once to read the account name, then discarded. */
  accessToken: string;
};

export type VercelShortLivedToken = { accessToken: string; expiresAt: Date; teamId: string | null };

async function tokenEndpoint(body: URLSearchParams, headers: Record<string, string>, fetchImpl: typeof fetch): Promise<Record<string, unknown>> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const res = await fetchImpl(`${VERCEL_API}/v2/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", "User-Agent": "Magic-Setup", ...headers },
      body,
      signal: ctrl.signal,
      redirect: "error",
      cache: "no-store",
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || typeof json.error === "string" || (json.error && typeof json.error === "object")) {
      const code =
        typeof json.error === "string"
          ? json.error
          : json.error && typeof json.error === "object" && typeof (json.error as { code?: unknown }).code === "string"
            ? String((json.error as { code: string }).code)
            : res.status === 429
              ? "rate_limit_exceeded"
              : `http_${res.status}`;
      throw new VercelOAuthError(code, "Vercel's sign-in service refused the request.");
    }
    return json;
  } catch (e) {
    if (e instanceof VercelOAuthError) throw e;
    throw new VercelOAuthError("unavailable", "Couldn't reach Vercel's sign-in service.");
  } finally {
    clearTimeout(t);
  }
}

export function parseInstallation(json: Record<string, unknown>): VercelInstallation {
  const installationId = typeof json.installation_id === "string" ? json.installation_id : "";
  if (!/^icfg_[A-Za-z0-9]{1,64}$/.test(installationId) || typeof json.access_token !== "string" || !json.access_token) {
    throw new VercelOAuthError("invalid_response", "Vercel returned an unexpected answer.");
  }
  return {
    installationId,
    teamId: typeof json.team_id === "string" && json.team_id ? json.team_id : null,
    userId: typeof json.user_id === "string" && json.user_id ? json.user_id : null,
    accessToken: json.access_token,
  };
}

export async function exchangeInstallCode(
  cfg: VercelConfig,
  args: { code: string; redirectUri: string },
  fetchImpl: typeof fetch = fetch
): Promise<VercelInstallation> {
  const json = await tokenEndpoint(
    new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, code: args.code, redirect_uri: args.redirectUri }),
    {},
    fetchImpl
  );
  return parseInstallation(json);
}

export function parseShortLivedToken(json: Record<string, unknown>, now = Date.now()): VercelShortLivedToken {
  if (typeof json.access_token !== "string" || !json.access_token) throw new VercelOAuthError("invalid_response", "Vercel returned no access token.");
  const exp = typeof json.expires_in === "number" ? json.expires_in : Number(json.expires_in);
  return {
    accessToken: json.access_token,
    // Default to Vercel's documented 1 hour if expires_in is missing.
    expiresAt: new Date(now + (Number.isFinite(exp) && exp > 0 ? exp : 3600) * 1000),
    teamId: typeof json.team_id === "string" && json.team_id ? json.team_id : null,
  };
}

/** Mint a 1-hour token for one installation (client_credentials, Basic auth). */
export async function mintShortLivedToken(cfg: VercelConfig, installationId: string, fetchImpl: typeof fetch = fetch): Promise<VercelShortLivedToken> {
  if (!/^icfg_[A-Za-z0-9]{1,64}$/.test(installationId)) throw new VercelOAuthError("invalid_installation", "Unknown Vercel installation.");
  const json = await tokenEndpoint(
    new URLSearchParams({ grant_type: "client_credentials", installation_id: installationId }),
    { Authorization: `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString("base64")}` },
    fetchImpl
  );
  return parseShortLivedToken(json);
}
