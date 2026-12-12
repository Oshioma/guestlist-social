// GET /api/magic/oauth/:provider/start: begin connecting a provider account.
//
//   github            → GitHub user authorisation with PKCE (S256)
//   github?mode=install → GitHub App install / "manage repository access"
//   vercel            → Vercel Integration install (personal account or team)
//   supabase          → Supabase OAuth with PKCE (S256); the user picks one organization
//   resend            → Resend OAuth 2.1 with PKCE (S256), scope full_access
// Other providers 404 until their stage ships. The caller must be signed in
// to Magic with write access. State is single use, short-lived and bound to
// the user + account.

import { NextResponse } from "next/server";
import { getMagicContextForAction } from "@/lib/magic/server/context";
import { checkRateLimits } from "@/lib/auth/rate-limit";
import { githubConfig } from "@/lib/magic/providers/github/config";
import { authorizeUrl, installUrl } from "@/lib/magic/providers/github/oauth";
import { vercelConfig } from "@/lib/magic/providers/vercel/config";
import { vercelInstallUrl } from "@/lib/magic/providers/vercel/oauth";
import { supabaseOAuthConfig } from "@/lib/magic/providers/supabase/config";
import { supabaseAuthorizeUrl } from "@/lib/magic/providers/supabase/oauth";
import { resendOAuthConfig } from "@/lib/magic/providers/resend/config";
import { resendAuthorizeUrl } from "@/lib/magic/providers/resend/oauth";
import { createOAuthState, safeReturnTo } from "@/lib/magic/server/oauth-states";
import { encryptionConfigured, pkceChallenge, randomToken } from "@/lib/magic/crypto";
import { requestOrigin } from "@/lib/magic/mcp/http";

export const dynamic = "force-dynamic";

const PROVIDERS = new Set(["github", "vercel", "supabase", "resend"]);

function back(origin: string, returnTo: string, provider: string, flag: string) {
  const u = new URL(returnTo, origin);
  u.searchParams.set(provider, flag);
  return NextResponse.redirect(u, { status: 303 });
}

export async function GET(req: Request, { params }: { params: Promise<{ provider: string }> }) {
  const { provider } = await params;
  if (!PROVIDERS.has(provider)) return new NextResponse("Not found", { status: 404 });
  const origin = requestOrigin(req);
  const url = new URL(req.url);
  const returnTo = safeReturnTo(url.searchParams.get("return_to"));

  const ctx = await getMagicContextForAction();
  if (!ctx) {
    // Sign-in only returns to /magic pages, so come back to where Connect was pressed.
    return NextResponse.redirect(new URL(`/magic/sign-in?next=${encodeURIComponent(returnTo)}`, origin), { status: 303 });
  }
  if (!ctx.canWrite) return back(origin, returnTo, provider, "forbidden");
  if (!(await checkRateLimits([{ key: `magic-${provider}-start:${ctx.user.id}`, limit: 20, windowSeconds: 600 }]))) {
    return back(origin, returnTo, provider, "slow_down");
  }
  if (!encryptionConfigured()) return back(origin, returnTo, provider, "unavailable");
  const base = { accountId: ctx.accountId, userId: ctx.user.id, provider, returnTo };

  try {
    if (provider === "vercel") {
      const cfg = vercelConfig();
      if (!cfg) return back(origin, returnTo, provider, "unavailable");
      const state = await createOAuthState({ ...base, mode: "install" });
      return NextResponse.redirect(vercelInstallUrl(cfg, state), { status: 303 });
    }

    if (provider === "supabase") {
      const cfg = supabaseOAuthConfig();
      if (!cfg) return back(origin, returnTo, provider, "unavailable");
      const verifier = randomToken(48);
      const state = await createOAuthState({ ...base, mode: "authorize", verifier });
      return NextResponse.redirect(
        supabaseAuthorizeUrl(cfg, { redirectUri: `${origin}/api/magic/oauth/supabase/callback`, state, codeChallenge: pkceChallenge(verifier) }),
        { status: 303 }
      );
    }

    if (provider === "resend") {
      const cfg = resendOAuthConfig(origin);
      if (!cfg) return back(origin, returnTo, provider, "unavailable");
      const verifier = randomToken(48);
      const state = await createOAuthState({ ...base, mode: "authorize", verifier });
      return NextResponse.redirect(
        resendAuthorizeUrl(cfg, { redirectUri: `${origin}/api/magic/oauth/resend/callback`, state, codeChallenge: pkceChallenge(verifier) }),
        { status: 303 }
      );
    }

    const cfg = githubConfig();
    if (!cfg) return back(origin, returnTo, provider, "unavailable");
    if (url.searchParams.get("mode") === "install") {
      const state = await createOAuthState({ ...base, mode: "install" });
      return NextResponse.redirect(installUrl(cfg, state), { status: 303 });
    }
    const verifier = randomToken(48);
    const state = await createOAuthState({ ...base, mode: "authorize", verifier });
    return NextResponse.redirect(
      authorizeUrl(cfg, { redirectUri: `${origin}/api/magic/oauth/github/callback`, state, codeChallenge: pkceChallenge(verifier) }),
      { status: 303 }
    );
  } catch {
    return back(origin, returnTo, provider, "error");
  }
}
