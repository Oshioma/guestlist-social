"use server";

// Magic Setup sign-up. It sits beside Guestlist's own (invite-only) sign-up
// and is gated by its own flag, MAGIC_SIGNUP_ENABLED (default OFF: fail
// closed until the operator opens it).
//
// A Magic sign-up creates the auth user plus a Magic account ONLY. It never
// creates a Guestlist team, role or client link, so a Magic customer is
// admitted to nothing in Guestlist Social (middleware is deny-by-default).

import { redirect } from "next/navigation";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { verifyTurnstile, captchaDisabled } from "@/lib/auth/turnstile";
import { looksLikeBot } from "@/lib/auth/bot-guard";
import { getClientIp, checkRateLimits } from "@/lib/auth/rate-limit";
import { authRedirectOrigin } from "@/lib/auth/request-origin";
import { magicSignupEnabled } from "./flags";

const THROTTLED = "Too many attempts. Please wait a moment and try again.";

export type MagicAuthState = {
  error?: string;
  success?: boolean;
  message?: string;
  fieldErrors?: Partial<Record<"fullName" | "email" | "password", string[]>>;
};

const signUpSchema = z.object({
  fullName: z.string().trim().min(1, "Enter your name.").max(120),
  email: z.string().trim().email("Enter a valid email address.").max(254),
  password: z.string().min(10, "Use at least 10 characters.").max(200),
});

export async function magicSignUp(_prev: MagicAuthState | null, formData: FormData): Promise<MagicAuthState> {
  if (!magicSignupEnabled()) return { error: "Sign-up isn't open yet. Please check back soon." };
  if (looksLikeBot(formData)) return { error: THROTTLED };

  const ip = await getClientIp();
  if (!(await checkRateLimits([{ key: `magic-signup:ip:${ip ?? "unknown"}`, limit: 5, windowSeconds: 3600 }]))) {
    return { error: THROTTLED };
  }

  // verifyTurnstile() only fails closed when *Guestlist's* public sign-up is on.
  // Magic's sign-up is public in its own right, so enforce the same posture
  // here: no CAPTCHA secret + CAPTCHA not explicitly disabled → refuse.
  if (!captchaDisabled() && !process.env.TURNSTILE_SECRET_KEY) {
    console.error("Magic sign-up refused: TURNSTILE_SECRET_KEY is not set (or set CAPTCHA_PROVIDER=none).");
    return { error: "Sign-up is temporarily unavailable. Please try again later." };
  }

  try {
    await verifyTurnstile(formData.get("cf-turnstile-response") as string | null, { remoteip: ip });
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Verification failed." };
  }

  const parsed = signUpSchema.safeParse({
    fullName: formData.get("fullName"),
    email: formData.get("email"),
    password: formData.get("password"),
  });
  if (!parsed.success) return { fieldErrors: parsed.error.flatten().fieldErrors };

  if (
    !(await checkRateLimits([
      { key: `magic-signup:email:${parsed.data.email.toLowerCase()}`, limit: 3, windowSeconds: 3600 },
    ]))
  ) {
    return { error: THROTTLED };
  }

  const supabase = await createClient();
  const { data, error } = await supabase.auth.signUp({
    email: parsed.data.email,
    password: parsed.data.password,
    options: {
      data: { full_name: parsed.data.fullName, signup_source: "magic" },
      // Same allow-listed callback as Guestlist sign-up; /post-login routes a
      // Magic-only account to /magic/dashboard.
      emailRedirectTo: `${await authRedirectOrigin()}/auth/callback?type=signup`,
    },
  });
  if (error) return { error: "We couldn't create your account. Please check your details and try again." };

  // Supabase obfuscates an existing email by returning a user with no
  // identities; only bootstrap a Magic account for a genuinely new user.
  const userId = data.user?.id;
  if (userId && (data.user?.identities?.length ?? 0) > 0) {
    const first = parsed.data.fullName.split(/\s+/)[0] || parsed.data.fullName;
    const admin = createAdminClient();
    const { error: acctErr } = await admin.rpc("magic_ensure_account", {
      p_user: userId,
      p_name: `${first}'s workspace`,
    });
    if (acctErr) {
      console.error("magic_ensure_account failed during sign-up:", acctErr.message);
      await admin.auth.admin.deleteUser(userId).catch(() => undefined);
      return { error: "We couldn't finish setting up your account. Please try again." };
    }
  }

  if (data.session) redirect("/magic/onboarding");

  return {
    success: true,
    message: "Check your email to confirm your address, then come back and sign in.",
  };
}
