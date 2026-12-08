"use server";

// Approve / deny a connection request from Claude (or another MCP client).

import { redirect } from "next/navigation";
import { getMagicContextForAction } from "@/lib/magic/server/context";
import { audit } from "@/lib/magic/server/audit";
import { buildRedirect, formatScope, grantableScopes, isClaudeRedirect, issuerUrl, parseScope } from "@/lib/magic/mcp/oauth";
import { issueAuthorizationCode } from "@/lib/magic/mcp/store";
import { AUTHORIZE_PATH } from "@/lib/magic/mcp/oauth";
import { AUTHORIZE_FIELDS, checkRequest } from "./request";

function getter(form: FormData) {
  return (k: string) => {
    const v = form.get(k);
    return typeof v === "string" && v !== "" ? v : null;
  };
}

function backToConsent(form: FormData): string {
  const q = new URLSearchParams();
  for (const f of AUTHORIZE_FIELDS) {
    const v = form.get(f);
    if (typeof v === "string" && v) q.set(f, v);
  }
  return `${AUTHORIZE_PATH}?${q.toString()}`;
}

export async function approveConnection(form: FormData): Promise<void> {
  const checked = await checkRequest(getter(form));
  if (checked.kind === "invalid") redirect(`${backToConsent(form)}`);
  if (checked.kind === "redirect_error") {
    redirect(buildRedirect(checked.redirectUri, { error: checked.error, error_description: checked.description, state: checked.state, iss: issuerUrl(checked.origin) }));
  }

  const ctx = await getMagicContextForAction();
  if (!ctx) redirect(`/magic/sign-in?next=${encodeURIComponent(backToConsent(form))}`);

  const scopes = grantableScopes(parseScope(checked.params.scope), ctx.canWrite);
  const scope = formatScope(scopes);
  let code: string;
  try {
    ({ code } = await issueAuthorizationCode({
      client: checked.client,
      userId: ctx.user.id,
      accountId: ctx.accountId,
      redirectUri: checked.params.redirectUri,
      codeChallenge: checked.params.codeChallenge,
      scope,
      resource: checked.resource,
    }));
  } catch {
    redirect(
      buildRedirect(checked.params.redirectUri, {
        error: "server_error",
        error_description: "Magic Setup couldn't complete the connection. Please try again.",
        state: checked.params.state,
        iss: issuerUrl(checked.origin),
      })
    );
  }

  await audit({
    accountId: ctx.accountId,
    actorType: "user",
    actorUserId: ctx.user.id,
    action: "mcp.connected",
    summary: `Connected ${isClaudeRedirect(checked.params.redirectUri) ? "Claude" : `an unverified app (“${checked.client.client_name}”)`} to Magic Setup`,
    details: { client: checked.client.client_name, scope },
  });

  redirect(buildRedirect(checked.params.redirectUri, { code, state: checked.params.state, iss: issuerUrl(checked.origin) }));
}

export async function denyConnection(form: FormData): Promise<void> {
  const checked = await checkRequest(getter(form));
  if (checked.kind === "invalid") redirect("/magic/claude");
  const redirectUri = checked.kind === "ok" ? checked.params.redirectUri : checked.redirectUri;
  const state = checked.kind === "ok" ? checked.params.state : checked.state;
  redirect(
    buildRedirect(redirectUri, {
      error: "access_denied",
      error_description: "The user declined the connection.",
      state,
      iss: issuerUrl(checked.origin),
    })
  );
}
