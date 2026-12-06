// RFC 7591 dynamic client registration. Claude registers itself here the
// first time a user adds the Magic Setup connector.
//
// Registration grants nothing by itself: a client can only get tokens after a
// signed-in user approves it on the consent page.

import { checkRateLimit } from "@/lib/auth/rate-limit";
import { validateRegistration } from "@/lib/magic/mcp/oauth";
import { registerClient, OAuthFailure } from "@/lib/magic/mcp/store";
import { clientIp, jsonResponse, oauthError, preflight, readJson } from "@/lib/magic/mcp/http";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (!(await checkRateLimit(`magic-mcp-register:${clientIp(req)}`, 30, 3600))) {
    return oauthError("slow_down", "Too many registrations from this address. Try again later.", 429);
  }
  const body = await readJson(req);
  if (body === undefined) return oauthError("invalid_client_metadata", "Body must be JSON.");

  const result = validateRegistration(body);
  if (!result.ok) return oauthError(result.error, result.description);
  const reg = result.value;

  try {
    const { clientId, clientSecret, issuedAt } = await registerClient(reg);
    return jsonResponse(
      {
        client_id: clientId,
        client_id_issued_at: issuedAt,
        ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
        client_name: reg.clientName,
        redirect_uris: reg.redirectUris,
        grant_types: reg.grantTypes,
        response_types: ["code"],
        token_endpoint_auth_method: reg.authMethod,
      },
      201
    );
  } catch (e) {
    if (e instanceof OAuthFailure) return oauthError(e.error, e.description, e.status);
    console.error("magic mcp register failed:", e instanceof Error ? e.message : e);
    return oauthError("server_error", "Registration failed.", 500);
  }
}

export function OPTIONS() {
  return preflight();
}
