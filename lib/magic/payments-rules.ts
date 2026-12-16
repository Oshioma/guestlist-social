// Pure rules for Stripe keys on a customer's website (Stage 9).
//
// Magic doesn't use Stripe Connect OAuth (Stripe marks it "not recommended
// for new Connect platforms"); the customer pastes their own keys once, Magic
// checks them with Stripe and puts them on the website's Vercel project. The
// keys are never stored by Magic and never pass through Claude.

export type StripeMode = "test" | "live";

const SECRET_RE = /^(sk|rk)_(test|live)_[A-Za-z0-9]{10,247}$/;
const PUBLISHABLE_RE = /^pk_(test|live)_[A-Za-z0-9]{10,247}$/;

export type KeyCheck =
  | { ok: true; mode: StripeMode; restricted: boolean }
  | { ok: false; field: "secretKey" | "publishableKey" | "allowLive"; message: string };

/** Shape checks only (the real check is a call to Stripe). Never echoes a key back. */
export function checkStripeKeys(input: { secretKey: string; publishableKey: string; allowLive: boolean }): KeyCheck {
  const secret = input.secretKey.trim();
  const pub = input.publishableKey.trim();
  const s = SECRET_RE.exec(secret);
  if (!s) {
    if (/^pk_/.test(secret)) return { ok: false, field: "secretKey", message: "That's the publishable key. The secret key starts with sk_ (or rk_ for a restricted key)." };
    return { ok: false, field: "secretKey", message: "The secret key should start with sk_test_, sk_live_, rk_test_ or rk_live_." };
  }
  const p = PUBLISHABLE_RE.exec(pub);
  if (!p) {
    if (/^(sk|rk)_/.test(pub)) return { ok: false, field: "publishableKey", message: "That's a secret key. The publishable key starts with pk_." };
    return { ok: false, field: "publishableKey", message: "The publishable key should start with pk_test_ or pk_live_." };
  }
  const mode = s[2] as StripeMode;
  if (p[1] !== mode) return { ok: false, field: "publishableKey", message: "One key is a test key and the other is live. Use a matching pair from the same Stripe mode." };
  if (mode === "live" && !input.allowLive) {
    return { ok: false, field: "allowLive", message: "These are live keys: real cards will be charged. Tick “Use live keys” to confirm, or use your test keys first." };
  }
  return { ok: true, mode, restricted: s[1] === "rk" };
}

/** The variables Magic sets on the website. */
export const STRIPE_ENV = {
  secret: "STRIPE_SECRET_KEY",
  publishable: "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY",
} as const;

/** Never show a key; show which kind it was. */
export function describeKey(mode: StripeMode, restricted: boolean): string {
  return `${restricted ? "Restricted" : "Secret"} ${mode} key`;
}
