// GET /api/magic/oauth/:provider/callback: GitHub returns here after the
// user authorises Magic's app, or after installing it / changing which
// repositories it can use.
//
// Security rules:
//   * A `code` is only exchanged with a valid, unused state that this signed-in
//     user created (with its PKCE verifier). GitHub doesn't document passing
//     `state` through the install flow, so an install return without a valid
//     state never exchanges its code: it only re-syncs installations using the
//     token Magic already holds, or restarts the authorise flow.
//   * Redirects only go to internal /magic paths.

import { NextResponse } from "next/server";
import { getMagicContextForAction } from "@/lib/magic/server/context";
import { githubConfig } from "@/lib/magic/providers/github/config";
import { exchangeCode, installUrl } from "@/lib/magic/providers/github/oauth";
import { consumeOAuthState, createOAuthState } from "@/lib/magic/server/oauth-states";
import { getGithubConnection, saveGithubAuthorisation, syncInstallations } from "@/lib/magic/server/github";
import { audit } from "@/lib/magic/server/audit";
import { safeErrorMessage } from "@/lib/magic/redact";
import { requestOrigin } from "@/lib/magic/mcp/http";

export const dynamic = "force-dynamic";

function back(origin: string, returnTo: string, flag: string) {
  const u = new URL(returnTo, origin);
  u.searchParams.set("github", flag);
  return NextResponse.redirect(u, { status: 303 });
}

export async function GET(req: Request, { params }: { params: Promise<{ provider: string }> }) {
  const { provider } = await params;
  if (provider !== "github") return new NextResponse("Not found", { status: 404 });
  const origin = requestOrigin(req);
  const q = new URL(req.url).searchParams;
  const fallback = "/magic/connect";

  const ctx = await getMagicContextForAction();
  if (!ctx) {
    return NextResponse.redirect(new URL(`/magic/sign-in?next=${encodeURIComponent("/magic/connect")}`, origin), { status: 303 });
  }
  const cfg = githubConfig();
  if (!cfg) return back(origin, fallback, "unavailable");

  const isInstallReturn = q.has("installation_id") || q.has("setup_action");
  const state = q.get("state");
  const consumed = state
    ? await consumeOAuthState({ state, accountId: ctx.accountId, userId: ctx.user.id, provider: "github" })
    : null;

  if (q.get("error")) {
    return back(origin, consumed?.returnTo ?? fallback, q.get("error") === "access_denied" ? "denied" : "error");
  }

  try {
    // ── Authorise flow (our state + PKCE verifier) ──────────────────────────
    if (consumed?.mode === "authorize" && q.get("code") && consumed.verifier) {
      const tokens = await exchangeCode(cfg, {
        code: q.get("code")!,
        redirectUri: `${origin}/api/magic/oauth/github/callback`,
        codeVerifier: consumed.verifier,
      });
      await saveGithubAuthorisation({ accountId: ctx.accountId, userId: ctx.user.id, tokens });
      const installs = await syncInstallations(ctx.accountId, tokens.accessToken);
      if (!installs.some((i) => i.status === "active")) {
        // Connected, but the app isn't installed anywhere yet: go straight to install.
        const next = await createOAuthState({ accountId: ctx.accountId, userId: ctx.user.id, provider: "github", mode: "install", returnTo: consumed.returnTo });
        return NextResponse.redirect(installUrl(cfg, next), { status: 303 });
      }
      return back(origin, consumed.returnTo, "connected");
    }

    // ── Install / repository-access return ──────────────────────────────────
    if (consumed?.mode === "install" || isInstallReturn) {
      const connection = await getGithubConnection(ctx.accountId);
      if (!connection || connection.status !== "connected") {
        // Never exchange an unverified code: ask the user to authorise properly.
        return NextResponse.redirect(new URL(`/api/magic/oauth/github/start?return_to=${encodeURIComponent(consumed?.returnTo ?? fallback)}`, origin), { status: 303 });
      }
      await syncInstallations(ctx.accountId);
      await audit({
        accountId: ctx.accountId,
        actorType: "user",
        actorUserId: ctx.user.id,
        action: "github.installation_updated",
        summary: "Updated which GitHub accounts and repositories Magic Setup can use",
      });
      return back(origin, consumed?.returnTo ?? fallback, "installed");
    }

    return back(origin, fallback, "expired");
  } catch (e) {
    console.error("magic github callback failed:", safeErrorMessage(e));
    await audit({
      accountId: ctx.accountId,
      actorType: "user",
      actorUserId: ctx.user.id,
      action: "github.connect_failed",
      outcome: "failure",
      summary: "Connecting GitHub failed",
      details: { reason: safeErrorMessage(e) },
    });
    return back(origin, consumed?.returnTo ?? fallback, "error");
  }
}
