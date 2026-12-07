import "server-only";

// Public Magic sign-up is OFF unless MAGIC_SIGNUP_ENABLED=true. Separate from
// Guestlist's own public_signup_enabled toggle so neither product can open the
// other's front door.
export function magicSignupEnabled(): boolean {
  return process.env.MAGIC_SIGNUP_ENABLED === "true";
}
