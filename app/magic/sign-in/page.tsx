import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { Brand } from "../_components/Brand";
import { SignInForm } from "./SignInForm";
import ClearDraftsOnSignOut from "@/app/(auth)/sign-in/ClearDraftsOnSignOut";
import { getMagicUser } from "@/lib/magic/server/context";
import { captchaDisabled } from "@/lib/auth/turnstile";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Sign in" };

function safeMagicNext(next: string | undefined): string {
  if (next && next.startsWith("/magic") && !next.startsWith("//") && !next.includes("\\")) {
    if (!/^\/magic\/(sign-in|start|sign-out)(\/|$|\?)/.test(next)) return next;
  }
  return "/magic/dashboard";
}

export default async function MagicSignInPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string; signed_out?: string }>;
}) {
  const { next, signed_out } = await searchParams;
  const target = safeMagicNext(next);
  if (!signed_out && (await getMagicUser())) redirect(target);

  const siteKey = captchaDisabled() ? null : (process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? null);

  return (
    <div className="mg-auth">
      {/* Wipe every saved form draft on this device after sign out. */}
      {signed_out && <ClearDraftsOnSignOut />}
      <header className="mg-container mg-land-nav">
        <Brand />
      </header>
      <main className="mg-container">
        <div className="mg-panel mg-auth-card">
          <h1>Welcome back</h1>
          <p className="mg-muted" style={{ marginTop: 8 }}>
            {signed_out ? "You've been signed out." : "Sign in to your Magic Setup account."}
          </p>
          <SignInForm next={target} siteKey={siteKey} />
        </div>
      </main>
    </div>
  );
}
