// Shared validation for the consent page and its server actions. The actions
// re-run every check: hidden form fields are never trusted.

import "server-only";
import { headers } from "next/headers";
import {
  checkAuthorizeParams,
  readAuthorizeParams,
  resourceUrl,
  type AuthorizeParams,
} from "@/lib/magic/mcp/oauth";
import { getClient, clientAllowsRedirect, type ClientRow } from "@/lib/magic/mcp/store";
import { originFromHeaders } from "@/lib/magic/mcp/http";

export type CheckedRequest =
  /** Client or redirect URI can't be trusted: show an error, never redirect. */
  | { kind: "invalid"; message: string }
  /** Trusted redirect, bad request: send the error back to the client. */
  | { kind: "redirect_error"; redirectUri: string; error: string; description: string; state: string | null; origin: string }
  | { kind: "ok"; client: ClientRow; params: AuthorizeParams & { redirectUri: string; codeChallenge: string }; origin: string; resource: string };

export async function checkRequest(get: (k: string) => string | null | undefined): Promise<CheckedRequest> {
  const params = readAuthorizeParams(get);
  const origin = originFromHeaders(await headers());
  const client = await getClient(params.clientId);
  if (!client) return { kind: "invalid", message: "This connection request came from an app Magic Setup doesn't recognise." };
  if (!clientAllowsRedirect(client, params.redirectUri)) {
    return { kind: "invalid", message: "This connection request has a return address Magic Setup can't verify." };
  }
  const resource = resourceUrl(origin);
  const err = checkAuthorizeParams(params, resource);
  if (err) {
    return { kind: "redirect_error", redirectUri: params.redirectUri, error: err.error, description: err.description, state: params.state, origin };
  }
  return {
    kind: "ok",
    client,
    params: { ...params, redirectUri: params.redirectUri, codeChallenge: params.codeChallenge! },
    origin,
    resource,
  };
}

export const AUTHORIZE_FIELDS = [
  "response_type",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "state",
  "scope",
  "resource",
] as const;
