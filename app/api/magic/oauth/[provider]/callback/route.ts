// GET /api/magic/oauth/:provider/callback: GitHub returns here after the
// user authorises Magic's app, or after installing it / changing which
// repositories it can use. Vercel returns here after the Integration is
// installed on a personal account or team. Supabase returns here after the
// user approves Magic's OAuth app for one organization. Resend returns here
// after the user approves Magic for their Resend team.
//
// Security rules (both providers):
//   * Vercel: the install code is exchanged only with a valid state this user
//     created. Installs started from Vercel's marketplace carry no state; they
//     are never bound to an account (the user is asked to start from Magic).
//   * A `code` is only exchanged with a valid, unused state that this signed-in
//     user created (with its PKCE verifier). GitHub doesn't document passing
//     `state` through the install flow, so an install return without a valid
//     state never exchanges its code: it only re-syncs installations using the
//     token Magic already holds, or restarts the authorise flow.
//   * Redirects only go to internal /magic paths.

import { NextResponse, after } from "next/server";
import { nudgeSetup, runDueJobs } from "@/lib/magic/workflow/engine";
import { getMagicContextForAction } from "@/lib/magic/server/context";
import { githubConfig } from "@/lib/magic/providers/github/config";
import { exchangeCode, installUrl } from "@/lib/magic/providers/github/oauth";
import { consumeOAuthState, createOAuthState } from "@/lib/magic/server/oauth-states";
import { getGithubConnection, saveGithubAuthorisation, syncInstallations } from "@/lib/magic/server/github";
import { vercelConfig } from "@/lib/magic/providers/vercel/config";
import { exchangeInstallCode } from "@/lib/magic/providers/vercel/oauth";
import { saveVercelInstallation } from "@/lib/magic/server/vercel";
import { supabaseOAuthConfig } from "@/lib/magic/providers/supabase/config";
import { exchangeSupabaseCode } from "@/lib/magic/providers/supabase/oauth";
import { saveSupabaseAuthorisation } from "@/lib/magic/server/supabase";
import { resendOAuthConfig } from "@/lib/magic/providers/resend/config";
import { exchangeResendCode } from "@/lib/magic/providers/resend/oauth";
import { saveResendAuthorisation } from "@/lib/magic/server/email";
import { MagicError } from "@/lib/magic/server/projects";
import type { MagicContext } from "@/lib/magic/server/context";
import { audit } from "@/lib/magic/server/audit";
import { safeErrorMessage } from "@/lib/magic/redact";
import { requestOrigin } from "@/lib/magic/mcp/http";

export const dynamic = "force-dynamic";

/** A setup may be waiting for this account: let it continue straight away. */
function nudge(accountId: string) {
  after(async () => {
    try {
      const id = await nudgeSetup(accountId);
      if (id) await runDueJobs({ workflowId: id, budgetMs: 20_000, worker: "kick" });
    } catch (e) {
      console.error("magic nudge failed:", safeErrorMessage(e));
    }
  });
}

function back(origin: string, returnTo: string, flag: string, provider = "github") {
  const u = new URL(returnTo, origin);
  u.searchParams.set(provider, flag);
  return NextResponse.redirect(u, { status: 303 });
}

export async function GET(req: Request, { params }: { params: Promise<{ provider: string }> }) {
  const { provider } = await params;
  if (provider !== "github" && provider !== "vercel" && provider !== "supabase" && provider !== "resend") return new NextResponse("Not found", { status: 404 });
  const origin = requestOrigin(req);
  const q = new URL(req.url).searchParams;
  const fallback = "/magic/connect";

  const ctx = await getMagicContextForAction();
  if (!ctx) {
    return NextResponse.redirect(new URL(`/magic/sign-in?next=${encodeURIComponent("/magic/connect")}`, origin), { status: 303 });
  }
  if (provider === "vercel") return vercelCallback(ctx, origin, q);
  if (provider === "supabase") return supabaseCallback(ctx, origin, q);
  if (provider === "resend") return resendCallback(ctx, origin, q);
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
      nudge(ctx.accountId);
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
      nudge(ctx.accountId);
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

async function vercelCallback(ctx: MagicContext, origin: string, q: URLSearchParams) {
  const fallback = "/magic/connect";
  const cfg = vercelConfig();
  if (!cfg) return back(origin, fallback, "unavailable", "vercel");
  const state = q.get("state");
  const consumed = state ? await consumeOAuthState({ state, accountId: ctx.accountId, userId: ctx.user.id, provider: "vercel" }) : null;
  const returnTo = consumed?.returnTo ?? fallback;
  if (q.get("error")) return back(origin, returnTo, "denied", "vercel");
  // No (valid) state: started outside Magic, or expired. Never exchange the code.
  if (!consumed || consumed.mode !== "install") return back(origin, fallback, state ? "expired" : "start_here", "vercel");
  const code = q.get("code");
  if (!code || code.length > 200) return back(origin, returnTo, "error", "vercel");
  try {
    const installation = await exchangeInstallCode(cfg, { code, redirectUri: `${origin}/api/magic/oauth/vercel/callback` });
    // The redirect's configurationId/teamId must agree with what Vercel's token endpoint says.
    const cfgId = q.get("configurationId");
    if (cfgId && cfgId !== installation.installationId) throw new Error("configuration mismatch");
    await saveVercelInstallation({ accountId: ctx.accountId, userId: ctx.user.id, installation });
    nudge(ctx.accountId);
    return back(origin, returnTo, "connected", "vercel");
  } catch (e) {
    console.error("magic vercel callback failed:", safeErrorMessage(e));
    await audit({
      accountId: ctx.accountId,
      actorType: "user",
      actorUserId: ctx.user.id,
      action: "vercel.connect_failed",
      outcome: "failure",
      summary: "Connecting Vercel failed",
      details: { reason: safeErrorMessage(e) },
    });
    return back(origin, returnTo, e instanceof MagicError && /another Magic workspace/.test(e.message) ? "taken" : "error", "vercel");
  }
}

async function supabaseCallback(ctx: MagicContext, origin: string, q: URLSearchParams) {
  const fallback = "/magic/connect";
  const cfg = supabaseOAuthConfig();
  if (!cfg) return back(origin, fallback, "unavailable", "supabase");
  const state = q.get("state");
  const consumed = state ? await consumeOAuthState({ state, accountId: ctx.accountId, userId: ctx.user.id, provider: "supabase" }) : null;
  const returnTo = consumed?.returnTo ?? fallback;
  if (q.get("error")) return back(origin, returnTo, q.get("error") === "access_denied" ? "denied" : "error", "supabase");
  // A code is only exchanged with a valid state this user created, and its PKCE verifier.
  if (!consumed || consumed.mode !== "authorize" || !consumed.verifier) return back(origin, fallback, "expired", "supabase");
  const code = q.get("code");
  if (!code || code.length > 500) return back(origin, returnTo, "error", "supabase");
  try {
    const tokens = await exchangeSupabaseCode(cfg, { code, redirectUri: `${origin}/api/magic/oauth/supabase/callback`, codeVerifier: consumed.verifier });
    await saveSupabaseAuthorisation({ accountId: ctx.accountId, userId: ctx.user.id, tokens });
    nudge(ctx.accountId);
    return back(origin, returnTo, "connected", "supabase");
  } catch (e) {
    console.error("magic supabase callback failed:", safeErrorMessage(e));
    await audit({
      accountId: ctx.accountId,
      actorType: "user",
      actorUserId: ctx.user.id,
      action: "supabase.connect_failed",
      outcome: "failure",
      summary: "Connecting Supabase failed",
      details: { reason: safeErrorMessage(e) },
    });
    return back(origin, returnTo, "error", "supabase");
  }
}

async function resendCallback(ctx: MagicContext, origin: string, q: URLSearchParams) {
  const fallback = "/magic/connect";
  const cfg = resendOAuthConfig(origin);
  if (!cfg) return back(origin, fallback, "unavailable", "resend");
  const state = q.get("state");
  const consumed = state ? await consumeOAuthState({ state, accountId: ctx.accountId, userId: ctx.user.id, provider: "resend" }) : null;
  const returnTo = consumed?.returnTo ?? fallback;
  if (q.get("error")) return back(origin, returnTo, q.get("error") === "access_denied" ? "denied" : "error", "resend");
  // A code is only exchanged with a valid state this user created, and its PKCE verifier.
  if (!consumed || consumed.mode !== "authorize" || !consumed.verifier) return back(origin, fallback, "expired", "resend");
  const code = q.get("code");
  if (!code || code.length > 500) return back(origin, returnTo, "error", "resend");
  try {
    const tokens = await exchangeResendCode(cfg, { code, redirectUri: `${origin}/api/magic/oauth/resend/callback`, codeVerifier: consumed.verifier });
    await saveResendAuthorisation({ accountId: ctx.accountId, userId: ctx.user.id, tokens, client: cfg });
    nudge(ctx.accountId);
    return back(origin, returnTo, "connected", "resend");
  } catch (e) {
    console.error("magic resend callback failed:", safeErrorMessage(e));
    await audit({
      accountId: ctx.accountId,
      actorType: "user",
      actorUserId: ctx.user.id,
      action: "resend.connect_failed",
      outcome: "failure",
      summary: "Connecting Resend failed",
      details: { reason: safeErrorMessage(e) },
    });
    return back(origin, returnTo, e instanceof MagicError && /full access/.test(e.message) ? "scope" : "error", "resend");
  }
}
