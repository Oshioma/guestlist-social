// OAuth 2.1 token endpoint: authorization_code (PKCE S256) and rotating
// refresh_token grants. Claude must get an answer within 10 seconds (30 for
// refresh), so this does a handful of indexed lookups and nothing else.

import { checkRateLimit } from "@/lib/auth/rate-limit";
import { resourceUrl } from "@/lib/magic/mcp/oauth";
import {
  authenticateClient,
  exchangeAuthorizationCode,
  refreshTokens,
  OAuthFailure,
} from "@/lib/magic/mcp/store";
import {
  basicCredentials,
  clientIp,
  jsonResponse,
  oauthError,
  preflight,
  readParams,
  requestOrigin,
} from "@/lib/magic/mcp/http";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (!(await checkRateLimit(`magic-mcp-token:${clientIp(req)}`, 120, 60))) {
    return oauthError("slow_down", "Too many requests. Try again shortly.", 429);
  }
  const params = await readParams(req);
  if (!params) return oauthError("invalid_request", "Unreadable request body.");

  const basic = basicCredentials(req);
  const clientId = basic?.clientId ?? params.client_id;
  const clientSecret = basic?.clientSecret ?? params.client_secret;
  const expectedResource = resourceUrl(requestOrigin(req));

  try {
    const client = await authenticateClient(clientId, clientSecret);
    if (params.grant_type === "authorization_code") {
      const tokens = await exchangeAuthorizationCode({
        client,
        code: params.code,
        redirectUri: params.redirect_uri,
        codeVerifier: params.code_verifier,
        resource: params.resource,
        expectedResource,
      });
      return jsonResponse(tokens);
    }
    if (params.grant_type === "refresh_token") {
      if (!client.grant_types.includes("refresh_token")) {
        return oauthError("unauthorized_client", "This client may not use refresh tokens.");
      }
      const tokens = await refreshTokens({
        client,
        refreshToken: params.refresh_token,
        scope: params.scope,
        resource: params.resource,
        expectedResource,
      });
      return jsonResponse(tokens);
    }
    return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
  } catch (e) {
    if (e instanceof OAuthFailure) {
      const extra: Record<string, string> =
        e.status === 401 && basic ? { "WWW-Authenticate": 'Basic realm="Magic Setup"' } : {};
      return oauthError(e.error, e.description, e.status, extra);
    }
    console.error("magic mcp token failed:", e instanceof Error ? e.message : e);
    return oauthError("server_error", "Token request failed.", 500);
  }
}

export function OPTIONS() {
  return preflight();
}
