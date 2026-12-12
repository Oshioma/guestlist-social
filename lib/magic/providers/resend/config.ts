// Resend OAuth client configuration for Magic Setup.
//
// Verified against resend.com/docs (2026-12-12): Resend's OAuth 2.1 server
// takes a client_id from (1) pre-registration, (2) a Client ID Metadata
// Document (CIMD: the client_id IS the https URL of a JSON document we host)
// or (3) dynamic registration. Resend prefers CIMD over dynamic registration.
//
//   * MAGIC_RESEND_OAUTH_CLIENT_ID (+ optional MAGIC_RESEND_OAUTH_CLIENT_SECRET)
//     set → a client registered once with POST /oauth/register. With a secret
//     it is a confidential client (client_secret_basic), without one public.
//   * Not set → Magic serves its own metadata document at
//     /api/magic/oauth/clients/resend.json and uses that URL as client_id
//     (a public client: PKCE is the proof). Needs an https origin, so it works
//     in production and preview deployments but not on http://localhost.
//
// Env names only are ever shown to the UI; values never leave the server.

import "server-only";

export const RESEND_API = "https://api.resend.com";
/** Domains and API keys need full_access; emails:send alone can only send. */
export const RESEND_SCOPE = "full_access";
export const RESEND_CLIENT_DOC_PATH = "/api/magic/oauth/clients/resend.json";

export type ResendOAuthConfig = {
  clientId: string;
  clientSecret: string | null;
  kind: "registered" | "metadata_document";
};

/** The metadata-document URL for an origin, or null when the origin can't host one (http, ports). */
export function resendClientDocUrl(origin: string): string | null {
  try {
    const u = new URL(origin);
    if (u.protocol !== "https:" || u.port || u.username || u.password) return null;
    // Resend compares the URL as an exact string: lowercase host, no port, a path, no fragment.
    return `https://${u.hostname.toLowerCase()}${RESEND_CLIENT_DOC_PATH}`;
  } catch {
    return null;
  }
}

export function resendOAuthConfig(origin: string): ResendOAuthConfig | null {
  if (process.env.MAGIC_RESEND_DISABLED === "1") return null;
  const id = process.env.MAGIC_RESEND_OAUTH_CLIENT_ID?.trim();
  if (id) return { clientId: id, clientSecret: process.env.MAGIC_RESEND_OAUTH_CLIENT_SECRET?.trim() || null, kind: "registered" };
  const doc = resendClientDocUrl(origin);
  return doc ? { clientId: doc, clientSecret: null, kind: "metadata_document" } : null;
}

/** The JSON document Resend fetches when client_id is our metadata-document URL. */
export function resendClientDocument(origin: string): Record<string, unknown> | null {
  const doc = resendClientDocUrl(origin);
  if (!doc) return null;
  const base = doc.slice(0, -RESEND_CLIENT_DOC_PATH.length);
  return {
    client_id: doc,
    client_name: "Magic Setup",
    client_uri: `${base}/magic`,
    redirect_uris: [`${base}/api/magic/oauth/resend/callback`],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: RESEND_SCOPE,
  };
}
