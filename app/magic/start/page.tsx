import Link from "next/link";
import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { Brand } from "../_components/Brand";
import { SignUpForm } from "./SignUpForm";
import { getMagicUser } from "@/lib/magic/server/context";
import { magicSignupEnabled } from "@/lib/magic/server/flags";
import { captchaDisabled } from "@/lib/auth/turnstile";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Get started" };

export default async function StartPage() {
  // Already signed in: getting started means onboarding.
  if (await getMagicUser()) redirect("/magic/onboarding");

  const open = magicSignupEnabled();
  const siteKey = captchaDisabled() ? null : (process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? null);

  return (
    <div className="mg-auth">
      <header className="mg-container mg-land-nav">
        <Brand />
      </header>
      <main className="mg-container">
        <div className="mg-panel mg-auth-card">
          <h1>Let's get you started</h1>
          <p className="mg-muted" style={{ marginTop: 8 }}>
            Create your free Magic Setup account. Next, you'll tell us what you want to build. It takes about two
            minutes and you don't need any technical knowledge.
          </p>
          {open ? (
            <SignUpForm renderedAt={Date.now()} siteKey={siteKey} />
          ) : (
            <div className="mg-stack" style={{ marginTop: 20 }}>
              <div className="mg-callout">
                Magic Setup is in early access and new sign-ups aren't open yet. If you already have an account, sign in
                below.
              </div>
              <Link href="/magic/sign-in" className="mg-btn mg-btn-primary" style={{ width: "100%" }}>
                Sign in
              </Link>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
