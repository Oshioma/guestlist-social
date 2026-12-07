"use client";

import { useActionState, useEffect } from "react";
import Link from "next/link";
import Script from "next/script";
import { magicSignUp, type MagicAuthState } from "@/lib/magic/server/auth-actions";
import { HONEYPOT_FIELD, FORM_TS_FIELD } from "@/lib/auth/bot-guard";
import { useDraft } from "../_components/useDraft";

export function SignUpForm({ renderedAt, siteKey }: { renderedAt: number; siteKey: string | null }) {
  const [state, action, pending] = useActionState<MagicAuthState | null, FormData>(magicSignUp, null);
  // Name and email only. The password is never stored as a draft.
  const draft = useDraft("signup", { fullName: "", email: "" });

  useEffect(() => {
    if (state?.success) draft.clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state?.success]);

  if (state?.success) {
    return (
      <div className="mg-stack">
        <div className="mg-callout green">{state.message}</div>
        <Link href="/magic/sign-in" className="mg-btn" style={{ width: "100%" }}>
          Go to sign in
        </Link>
      </div>
    );
  }

  return (
    <form action={action} onSubmit={() => draft.clear()} className="mg-stack" style={{ marginTop: 20 }}>
      {state?.error && <div className="mg-callout red">{state.error}</div>}
      <input type="hidden" name={FORM_TS_FIELD} value={renderedAt} />
      <div className="mg-hp" aria-hidden="true">
        <label htmlFor={HONEYPOT_FIELD}>Company</label>
        <input id={HONEYPOT_FIELD} name={HONEYPOT_FIELD} type="text" tabIndex={-1} autoComplete="off" />
      </div>

      <div className="mg-field">
        <label htmlFor="fullName">Your name</label>
        <input
          id="fullName"
          name="fullName"
          className={`mg-input${state?.fieldErrors?.fullName ? " invalid" : ""}`}
          autoComplete="name"
          required
          value={draft.values.fullName}
          onChange={(e) => draft.set("fullName", e.target.value)}
        />
        {state?.fieldErrors?.fullName && <span className="mg-error">{state.fieldErrors.fullName[0]}</span>}
      </div>
      <div className="mg-field">
        <label htmlFor="email">Email</label>
        <input
          id="email"
          name="email"
          type="email"
          className={`mg-input${state?.fieldErrors?.email ? " invalid" : ""}`}
          autoComplete="email"
          required
          value={draft.values.email}
          onChange={(e) => draft.set("email", e.target.value)}
        />
        {state?.fieldErrors?.email && <span className="mg-error">{state.fieldErrors.email[0]}</span>}
      </div>
      <div className="mg-field">
        <label htmlFor="password">Password</label>
        <input
          id="password"
          name="password"
          type="password"
          className={`mg-input${state?.fieldErrors?.password ? " invalid" : ""}`}
          autoComplete="new-password"
          minLength={10}
          required
        />
        {state?.fieldErrors?.password ? (
          <span className="mg-error">{state.fieldErrors.password[0]}</span>
        ) : (
          <span className="mg-faint">At least 10 characters.</span>
        )}
      </div>

      {siteKey && (
        <>
          <div className="cf-turnstile" data-sitekey={siteKey} />
          <Script src="https://challenges.cloudflare.com/turnstile/v0/api.js" strategy="lazyOnload" />
        </>
      )}

      <button type="submit" className="mg-btn mg-btn-primary mg-btn-lg" disabled={pending} style={{ width: "100%" }}>
        {pending ? "Creating your account…" : "Create free account"}
      </button>
      <p className="mg-faint" style={{ textAlign: "center" }}>
        Already have an account? <Link href="/magic/sign-in">Sign in</Link>
      </p>
    </form>
  );
}
