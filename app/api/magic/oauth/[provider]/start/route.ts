// GET /api/magic/oauth/:provider/start: begin connecting a provider account.
//
// GitHub only (Stage 3); other providers 404 until their stage ships.
//   ?mode=install   → GitHub App install / "manage repository access" page
//   (default)       → GitHub user authorisation with PKCE (S256)
// The caller must be signed in to Magic with write access. State is single
// use, short-lived and bound to the user + account.

import { NextResponse } from "next/server";
import { getMagicContextForAction } from "@/lib/magic/server/context";
import { checkRateLimits } from "@/lib/auth/rate-limit";
import { githubConfig } from "@/lib/magic/providers/github/config";
import { authorizeUrl, installUrl } from "@/lib/magic/providers/github/oauth";
import { createOAuthState, safeReturnTo } from "@/lib/magic/server/oauth-states";
import { encryptionConfigured, pkceChallenge, randomToken } from "@/lib/magic/crypto";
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
  const url = new URL(req.url);
  const returnTo = safeReturnTo(url.searchParams.get("return_to"));

  const ctx = await getMagicContextForAction();
  if (!ctx) {
    // Sign-in only returns to /magic pages, so come back to where Connect was pressed.
    return NextResponse.redirect(new URL(`/magic/sign-in?next=${encodeURIComponent(returnTo)}`, origin), { status: 303 });
  }
  const cfg = githubConfig();
  if (!cfg || !encryptionConfigured()) return back(origin, returnTo, "unavailable");
  if (!ctx.canWrite) return back(origin, returnTo, "forbidden");
  if (!(await checkRateLimits([{ key: `magic-github-start:${ctx.user.id}`, limit: 20, windowSeconds: 600 }]))) {
    return back(origin, returnTo, "slow_down");
  }

  try {
    if (url.searchParams.get("mode") === "install") {
      const state = await createOAuthState({ accountId: ctx.accountId, userId: ctx.user.id, provider: "github", mode: "install", returnTo });
      return NextResponse.redirect(installUrl(cfg, state), { status: 303 });
    }
    const verifier = randomToken(48);
    const state = await createOAuthState({ accountId: ctx.accountId, userId: ctx.user.id, provider: "github", mode: "authorize", verifier, returnTo });
    return NextResponse.redirect(
      authorizeUrl(cfg, { redirectUri: `${origin}/api/magic/oauth/github/callback`, state, codeChallenge: pkceChallenge(verifier) }),
      { status: 303 }
    );
  } catch {
    return back(origin, returnTo, "error");
  }
}
