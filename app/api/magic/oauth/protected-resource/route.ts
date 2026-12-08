// RFC 9728 protected-resource metadata for /api/magic/mcp.
// Served at /.well-known/oauth-protected-resource/api/magic/mcp (rewrite in
// next.config.ts) and here directly.

import { protectedResourceMetadata } from "@/lib/magic/mcp/oauth";
import { jsonResponse, preflight, requestOrigin } from "@/lib/magic/mcp/http";

export const dynamic = "force-dynamic";

export function GET(req: Request) {
  return jsonResponse(protectedResourceMetadata(requestOrigin(req)), 200, { "Cache-Control": "public, max-age=300" });
}

export function OPTIONS() {
  return preflight();
}
