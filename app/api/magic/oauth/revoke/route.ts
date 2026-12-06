// RFC 7009 token revocation. Answers 200 for any well-formed request, so it
// never reveals whether a token existed.

import { authenticateClient, revokeToken, OAuthFailure } from "@/lib/magic/mcp/store";
import { basicCredentials, jsonResponse, oauthError, preflight, readParams } from "@/lib/magic/mcp/http";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const params = await readParams(req);
  if (!params) return oauthError("invalid_request", "Unreadable request body.");
  const basic = basicCredentials(req);
  try {
    const client = await authenticateClient(basic?.clientId ?? params.client_id, basic?.clientSecret ?? params.client_secret);
    await revokeToken(client.client_id, params.token);
    return jsonResponse({});
  } catch (e) {
    if (e instanceof OAuthFailure) return oauthError(e.error, e.description, e.status);
    console.error("magic mcp revoke failed:", e instanceof Error ? e.message : e);
    return oauthError("server_error", "Revocation failed.", 500);
  }
}

export function OPTIONS() {
  return preflight();
}
