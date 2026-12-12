// GET /api/magic/oauth/clients/resend.json: Magic Setup's OAuth Client ID
// Metadata Document for Resend. When no client is pre-registered, this URL
// IS Magic's client_id: Resend fetches it at /oauth/authorize to learn
// Magic's name, redirect URI and scope. Public, static, no secrets.
//
// Resend's rules (resend.com/docs, 2026-12-12): served at the exact URL with
// a 2xx (no redirects), at most 5 KB, client_id equal to the URL, https
// redirect URIs on the same host; max-age is honoured (5 min to 24 h).

import { NextResponse } from "next/server";
import { resendClientDocument } from "@/lib/magic/providers/resend/config";
import { requestOrigin } from "@/lib/magic/mcp/http";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const doc = resendClientDocument(requestOrigin(req));
  if (!doc) return new NextResponse("Not found", { status: 404 });
  return NextResponse.json(doc, { headers: { "Cache-Control": "public, max-age=3600" } });
}
