"use client";

import { useActionState } from "react";
import Link from "next/link";
import Script from "next/script";
import { signInWithPassword, type ActionState } from "@/lib/auth/actions";
import { useDraft } from "../_components/useDraft";

export function SignInForm({ next, siteKey }: { next: string; siteKey: string | null }) {
  // Shared, rate-limited Guestlist sign-in action; it hands off to /post-login,
  // which honours a /magic `next`.
  const [state, action, pending] = useActionState<ActionState | null, FormData>(signInWithPassword, null);
  const draft = useDraft("signin", { email: "" }); // email only, never the password

  return (
    <form action={action} onSubmit={() => draft.clear()} className="mg-stack" style={{ marginTop: 20 }}>
      {state?.error && <div className="mg-callout red">{state.error}</div>}
      <input type="hidden" name="next" value={next} />
      <div className="mg-field">
        <label htmlFor="email">Email</label>
        <input
          id="email"
          name="email"
          type="email"
          className="mg-input"
          autoComplete="email"
          required
          value={draft.values.email}
          onChange={(e) => draft.set("email", e.target.value)}
        />
      </div>
      <div className="mg-field">
        <label htmlFor="password">Password</label>
        <input id="password" name="password" type="password" className="mg-input" autoComplete="current-password" required />
      </div>
      {siteKey && (
        <>
          <div className="cf-turnstile" data-sitekey={siteKey} />
          <Script src="https://challenges.cloudflare.com/turnstile/v0/api.js" strategy="lazyOnload" />
        </>
      )}
      <button type="submit" className="mg-btn mg-btn-primary mg-btn-lg" disabled={pending} style={{ width: "100%" }}>
        {pending ? "Signing in…" : "Sign in"}
      </button>
      <div className="mg-spread mg-faint">
        <Link href="/forgot-password">Forgot your password?</Link>
        <Link href="/magic/start">Create an account</Link>
      </div>
    </form>
  );
}
