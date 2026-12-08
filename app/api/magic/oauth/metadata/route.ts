// RFC 8414 authorization-server metadata for the issuer
// <origin>/api/magic/oauth. Served at
// /.well-known/oauth-authorization-server/api/magic/oauth (rewrite in
// next.config.ts) and here directly.

import { authorizationServerMetadata } from "@/lib/magic/mcp/oauth";
import { jsonResponse, preflight, requestOrigin } from "@/lib/magic/mcp/http";

export const dynamic = "force-dynamic";

export function GET(req: Request) {
  return jsonResponse(authorizationServerMetadata(requestOrigin(req)), 200, { "Cache-Control": "public, max-age=300" });
}

export function OPTIONS() {
  return preflight();
}
