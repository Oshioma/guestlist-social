// Persistence for Magic's MCP OAuth server: clients, grants, codes, tokens.
//
// Service-role client throughout: these tables have no customer policies
// (grants have a select-own policy for the settings page only). Every lookup
// is by the SHA-256 hash of a random token, or by ids derived from one, so
// there is no tenant-scoping question here: a caller only ever reaches rows
// its own secret points at. The user/account on a grant come from the
// authenticated consent step, never from the client.

import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { randomToken, sha256Hex, safeEqualHex } from "../crypto";
import {
  ACCESS_TOKEN_TTL_S,
  AUTH_CODE_TTL_S,
  REFRESH_TOKEN_TTL_S,
  TOKEN_PREFIX,
  looksLikeToken,
  narrowScope,
  redirectHost,
  redirectUriAllowed,
  resourceMatches,
  verifyPkce,
  type ValidRegistration,
} from "./oauth";

export type ClientRow = {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  token_endpoint_auth_method: "none" | "client_secret_post" | "client_secret_basic";
  client_secret_hash: string | null;
  created_at: string;
};

export class OAuthFailure extends Error {
  constructor(
    public readonly error: string,
    public readonly description: string,
    public readonly status = 400
  ) {
    super(description);
  }
}

const iso = (secondsFromNow: number) => new Date(Date.now() + secondsFromNow * 1000).toISOString();

// ── Clients ─────────────────────────────────────────────────────────────────

export async function registerClient(reg: ValidRegistration) {
  const admin = createAdminClient();
  const clientId = TOKEN_PREFIX.client + randomToken(24);
  const clientSecret = reg.authMethod === "none" ? null : TOKEN_PREFIX.clientSecret + randomToken(32);
  const { data, error } = await admin
    .from("magic_mcp_clients")
    .insert({
      client_id: clientId,
      client_name: reg.clientName,
      redirect_uris: reg.redirectUris,
      grant_types: reg.grantTypes,
      token_endpoint_auth_method: reg.authMethod,
      client_secret_hash: clientSecret ? sha256Hex(clientSecret) : null,
      client_uri: reg.clientUri,
      software_id: reg.softwareId,
      software_version: reg.softwareVersion,
    })
    .select("created_at")
    .single();
  if (error || !data) throw new OAuthFailure("server_error", "Couldn't register the client.", 500);
  return { clientId, clientSecret, issuedAt: Math.floor(new Date(data.created_at as string).getTime() / 1000) };
}

export async function getClient(clientId: string | null | undefined): Promise<ClientRow | null> {
  if (!clientId || !looksLikeToken(clientId, "client")) return null;
  const admin = createAdminClient();
  const { data } = await admin
    .from("magic_mcp_clients")
    .select("client_id, client_name, redirect_uris, grant_types, token_endpoint_auth_method, client_secret_hash, created_at")
    .eq("client_id", clientId)
    .maybeSingle();
  return (data as ClientRow | null) ?? null;
}

/** Validate the client on the token/revocation endpoints. */
export async function authenticateClient(
  clientId: string | null | undefined,
  clientSecret: string | null | undefined
): Promise<ClientRow> {
  const client = await getClient(clientId);
  if (!client) throw new OAuthFailure("invalid_client", "Unknown client.", 401);
  if (client.token_endpoint_auth_method !== "none") {
    if (!clientSecret || !client.client_secret_hash || !safeEqualHex(sha256Hex(clientSecret), client.client_secret_hash)) {
      throw new OAuthFailure("invalid_client", "Client authentication failed.", 401);
    }
  }
  return client;
}

/** The redirect URI rules for /authorize. */
export function clientAllowsRedirect(client: ClientRow, redirectUri: string | null): redirectUri is string {
  return !!redirectUri && redirectUriAllowed(client.redirect_uris, redirectUri);
}

// ── Consent → authorization code ────────────────────────────────────────────

export async function issueAuthorizationCode(input: {
  client: ClientRow;
  userId: string;
  accountId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  resource: string;
}): Promise<{ code: string; grantId: string }> {
  const admin = createAdminClient();

  // One live grant per (client, user, account): reconnecting the same client
  // updates it instead of piling up rows in "Connected apps".
  const { data: existing } = await admin
    .from("magic_mcp_grants")
    .select("id")
    .eq("client_id", input.client.client_id)
    .eq("user_id", input.userId)
    .eq("account_id", input.accountId)
    .is("revoked_at", null)
    .maybeSingle();

  let grantId = existing?.id as string | undefined;
  if (grantId) {
    const { error } = await admin.from("magic_mcp_grants").update({ scope: input.scope }).eq("id", grantId);
    if (error) throw new OAuthFailure("server_error", "Couldn't save your approval.", 500);
  } else {
    const { data, error } = await admin
      .from("magic_mcp_grants")
      .insert({
        client_id: input.client.client_id,
        client_name: input.client.client_name,
        redirect_host: redirectHost(input.redirectUri),
        user_id: input.userId,
        account_id: input.accountId,
        scope: input.scope,
      })
      .select("id")
      .single();
    if (error || !data) throw new OAuthFailure("server_error", "Couldn't save your approval.", 500);
    grantId = data.id as string;
  }

  const code = TOKEN_PREFIX.code + randomToken(32);
  const { error } = await admin.from("magic_mcp_auth_codes").insert({
    code_hash: sha256Hex(code),
    grant_id: grantId,
    client_id: input.client.client_id,
    redirect_uri: input.redirectUri,
    code_challenge: input.codeChallenge,
    scope: input.scope,
    resource: input.resource,
    expires_at: iso(AUTH_CODE_TTL_S),
  });
  if (error) throw new OAuthFailure("server_error", "Couldn't create the authorization code.", 500);
  return { code, grantId };
}

// ── Tokens ──────────────────────────────────────────────────────────────────

export type TokenResponse = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
};

async function issueTokens(input: {
  grantId: string;
  clientId: string;
  familyId: string;
  scope: string;
  resource: string;
}): Promise<TokenResponse> {
  const admin = createAdminClient();
  const access = TOKEN_PREFIX.access + randomToken(32);
  const refresh = TOKEN_PREFIX.refresh + randomToken(32);
  const base = {
    grant_id: input.grantId,
    client_id: input.clientId,
    family_id: input.familyId,
    scope: input.scope,
    resource: input.resource,
  };
  const { error } = await admin.from("magic_mcp_tokens").insert([
    { ...base, token_hash: sha256Hex(access), kind: "access", expires_at: iso(ACCESS_TOKEN_TTL_S) },
    { ...base, token_hash: sha256Hex(refresh), kind: "refresh", expires_at: iso(REFRESH_TOKEN_TTL_S) },
  ]);
  if (error) throw new OAuthFailure("server_error", "Couldn't issue tokens.", 500);
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_S, refresh_token: refresh, scope: input.scope };
}

async function revokeFamily(familyId: string) {
  const admin = createAdminClient();
  await admin.from("magic_mcp_tokens").update({ revoked_at: new Date().toISOString() }).eq("family_id", familyId).is("revoked_at", null);
}

async function grantIsLive(grantId: string): Promise<boolean> {
  const admin = createAdminClient();
  const { data } = await admin.from("magic_mcp_grants").select("revoked_at").eq("id", grantId).maybeSingle();
  return !!data && data.revoked_at == null;
}

type CodeRow = {
  code_hash: string;
  grant_id: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  resource: string;
  family_id: string;
  expires_at: string;
  used_at: string | null;
};

export async function exchangeAuthorizationCode(input: {
  client: ClientRow;
  code: string | undefined;
  redirectUri: string | undefined;
  codeVerifier: string | undefined;
  resource: string | undefined;
  expectedResource: string;
}): Promise<TokenResponse> {
  if (!input.code || !looksLikeToken(input.code, "code")) throw new OAuthFailure("invalid_grant", "Invalid authorization code.");
  const admin = createAdminClient();
  const hash = sha256Hex(input.code);
  const cols = "code_hash, grant_id, client_id, redirect_uri, code_challenge, scope, resource, family_id, expires_at, used_at";

  // Consume atomically: only one request can flip used_at from null.
  const { data: claimed } = await admin
    .from("magic_mcp_auth_codes")
    .update({ used_at: new Date().toISOString() })
    .eq("code_hash", hash)
    .is("used_at", null)
    .select(cols)
    .maybeSingle();

  if (!claimed) {
    const { data: prior } = await admin.from("magic_mcp_auth_codes").select(cols).eq("code_hash", hash).maybeSingle();
    if (prior && (prior as CodeRow).used_at) {
      // Replay: revoke everything issued from this code.
      await revokeFamily((prior as CodeRow).family_id);
      throw new OAuthFailure("invalid_grant", "This authorization code has already been used.");
    }
    throw new OAuthFailure("invalid_grant", "Invalid authorization code.");
  }
  const row = claimed as CodeRow;
  if (new Date(row.expires_at).getTime() < Date.now()) throw new OAuthFailure("invalid_grant", "The authorization code has expired.");
  if (row.client_id !== input.client.client_id) throw new OAuthFailure("invalid_grant", "The code was issued to another client.");
  if (!input.redirectUri || input.redirectUri !== row.redirect_uri) throw new OAuthFailure("invalid_grant", "redirect_uri does not match.");
  if (!verifyPkce(input.codeVerifier, row.code_challenge)) throw new OAuthFailure("invalid_grant", "PKCE verification failed.");
  if (!resourceMatches(row.resource, input.expectedResource)) throw new OAuthFailure("invalid_target", "The code was issued for another resource.");
  if (input.resource && !resourceMatches(input.resource, row.resource)) throw new OAuthFailure("invalid_target", "resource does not match.");
  if (!(await grantIsLive(row.grant_id))) throw new OAuthFailure("invalid_grant", "Access was revoked.");

  await admin.from("magic_mcp_clients").update({ last_used_at: new Date().toISOString() }).eq("client_id", row.client_id);
  return issueTokens({ grantId: row.grant_id, clientId: row.client_id, familyId: row.family_id, scope: row.scope, resource: row.resource });
}

type TokenRow = {
  token_hash: string;
  kind: "access" | "refresh";
  grant_id: string;
  client_id: string;
  family_id: string;
  scope: string;
  resource: string;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
};
const TOKEN_COLS = "token_hash, kind, grant_id, client_id, family_id, scope, resource, expires_at, used_at, revoked_at";

export async function refreshTokens(input: {
  client: ClientRow;
  refreshToken: string | undefined;
  scope: string | undefined;
  resource: string | undefined;
  expectedResource: string;
}): Promise<TokenResponse> {
  if (!input.refreshToken || !looksLikeToken(input.refreshToken, "refresh")) throw new OAuthFailure("invalid_grant", "Invalid refresh token.");
  const admin = createAdminClient();
  const hash = sha256Hex(input.refreshToken);

  const { data: claimed } = await admin
    .from("magic_mcp_tokens")
    .update({ used_at: new Date().toISOString() })
    .eq("token_hash", hash)
    .eq("kind", "refresh")
    .is("used_at", null)
    .is("revoked_at", null)
    .select(TOKEN_COLS)
    .maybeSingle();

  if (!claimed) {
    const { data: prior } = await admin.from("magic_mcp_tokens").select(TOKEN_COLS).eq("token_hash", hash).eq("kind", "refresh").maybeSingle();
    if (prior && (prior as TokenRow).used_at) {
      // Rotation replay (OAuth 2.1 §4.3.1): the token may have leaked.
      await revokeFamily((prior as TokenRow).family_id);
      throw new OAuthFailure("invalid_grant", "This refresh token was already used. Please reconnect.");
    }
    throw new OAuthFailure("invalid_grant", "Invalid refresh token.");
  }
  const row = claimed as TokenRow;
  if (row.client_id !== input.client.client_id) {
    await revokeFamily(row.family_id);
    throw new OAuthFailure("invalid_grant", "The token was issued to another client.");
  }
  if (new Date(row.expires_at).getTime() < Date.now()) throw new OAuthFailure("invalid_grant", "The refresh token has expired. Please reconnect.");
  if (!resourceMatches(row.resource, input.expectedResource)) throw new OAuthFailure("invalid_target", "The token was issued for another resource.");
  if (input.resource && !resourceMatches(input.resource, row.resource)) throw new OAuthFailure("invalid_target", "resource does not match.");
  if (!(await grantIsLive(row.grant_id))) throw new OAuthFailure("invalid_grant", "Access was revoked. Please reconnect.");

  // The grant's current scope caps the token (a role downgrade narrows it).
  const { data: grant } = await admin.from("magic_mcp_grants").select("scope").eq("id", row.grant_id).single();
  const capped = narrowScope((grant?.scope as string) ?? "magic:read", row.scope) ?? "magic:read";
  const scope = narrowScope(capped, input.scope);
  if (!scope) throw new OAuthFailure("invalid_scope", "Requested scope exceeds the original grant.");

  return issueTokens({ grantId: row.grant_id, clientId: row.client_id, familyId: row.family_id, scope, resource: row.resource });
}

/** RFC 7009: always "succeeds" for the caller, revokes only the caller's own tokens. */
export async function revokeToken(clientId: string, token: string | undefined): Promise<void> {
  if (!token || !(looksLikeToken(token, "access") || looksLikeToken(token, "refresh"))) return;
  const admin = createAdminClient();
  const { data } = await admin.from("magic_mcp_tokens").select(TOKEN_COLS).eq("token_hash", sha256Hex(token)).maybeSingle();
  const row = data as TokenRow | null;
  if (!row || row.client_id !== clientId) return;
  if (row.kind === "refresh") await revokeFamily(row.family_id);
  else await admin.from("magic_mcp_tokens").update({ revoked_at: new Date().toISOString() }).eq("token_hash", row.token_hash);
}

// ── Resource server ─────────────────────────────────────────────────────────

export type ValidatedToken = {
  grantId: string;
  clientId: string;
  clientName: string;
  /** True when the grant returns to Claude's own callback host (verifiable), not just a client claiming the name. */
  isClaude: boolean;
  userId: string;
  accountId: string;
  scope: string;
};

export async function validateAccessToken(raw: string, expectedResource: string): Promise<ValidatedToken | null> {
  if (!looksLikeToken(raw, "access")) return null;
  const admin = createAdminClient();
  const { data } = await admin
    .from("magic_mcp_tokens")
    .select("kind, grant_id, client_id, scope, resource, expires_at, revoked_at, magic_mcp_grants!inner(user_id, account_id, client_name, redirect_host, revoked_at, last_used_at)")
    .eq("token_hash", sha256Hex(raw))
    .eq("kind", "access")
    .maybeSingle();
  if (!data) return null;
  const grant = (Array.isArray(data.magic_mcp_grants) ? data.magic_mcp_grants[0] : data.magic_mcp_grants) as
    | { user_id: string; account_id: string; client_name: string; redirect_host: string; revoked_at: string | null; last_used_at: string | null }
    | undefined;
  if (!grant || grant.revoked_at || data.revoked_at) return null;
  if (new Date(data.expires_at as string).getTime() < Date.now()) return null;
  // Audience check (RFC 8707): a token minted for another resource is refused.
  if (!resourceMatches(data.resource as string, expectedResource)) return null;

  // "Last used", at most once every 5 minutes per grant.
  const last = grant.last_used_at ? new Date(grant.last_used_at).getTime() : 0;
  if (Date.now() - last > 5 * 60 * 1000) {
    await admin.from("magic_mcp_grants").update({ last_used_at: new Date().toISOString() }).eq("id", data.grant_id);
  }
  return {
    grantId: data.grant_id as string,
    clientId: data.client_id as string,
    clientName: grant.client_name,
    isClaude: grant.redirect_host === "claude.ai" || grant.redirect_host === "claude.com",
    userId: grant.user_id,
    accountId: grant.account_id,
    scope: data.scope as string,
  };
}

/** Revoke a grant the signed-in user owns (Settings → Connected apps). */
export async function revokeGrant(grantId: string, userId: string, accountId: string): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(grantId)) return false;
  const admin = createAdminClient();
  const now = new Date().toISOString();
  const { data } = await admin
    .from("magic_mcp_grants")
    .update({ revoked_at: now })
    .eq("id", grantId)
    .eq("user_id", userId)
    .eq("account_id", accountId)
    .is("revoked_at", null)
    .select("id, client_name")
    .maybeSingle();
  if (!data) return false;
  await admin.from("magic_mcp_tokens").update({ revoked_at: now }).eq("grant_id", grantId).is("revoked_at", null);
  return true;
}
