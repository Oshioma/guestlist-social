// One-time OAuth `state` records for provider authorisations (GitHub first).
//
// Only a SHA-256 of the state is stored. The PKCE verifier is encrypted with
// AES-GCM and bound (AAD) to the state hash, so a row can't be swapped. A
// state is consumed atomically (used_at), expires after 10 minutes, and is
// bound to the user, account and provider that started it.

import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { decryptSecret, encryptSecret, randomToken, sha256Hex } from "../crypto";

export type OAuthStateMode = "authorize" | "install";

const verifierAad = (stateHash: string) => `magic-oauth-state:v1:${stateHash}`;

/** Only internal Magic paths may be returned to (no open redirects). */
export function safeReturnTo(raw: string | null | undefined): string {
  if (!raw) return "/magic/connect";
  if (!/^\/magic(\/[A-Za-z0-9._~\-\/]*)?(\?[A-Za-z0-9._~\-=&%]*)?$/.test(raw)) return "/magic/connect";
  if (raw.includes("//") || raw.includes("\\") || raw.includes("..")) return "/magic/connect";
  return raw;
}

export async function createOAuthState(input: {
  accountId: string;
  userId: string;
  provider: string;
  mode: OAuthStateMode;
  verifier?: string;
  returnTo?: string | null;
}): Promise<string> {
  const state = randomToken(32);
  const stateHash = sha256Hex(state);
  const enc = input.verifier ? encryptSecret(input.verifier, verifierAad(stateHash)) : null;
  const admin = createAdminClient();
  const { error } = await admin.from("magic_oauth_states").insert({
    state_hash: stateHash,
    account_id: input.accountId,
    user_id: input.userId,
    provider: input.provider,
    mode: input.mode,
    verifier_cipher: enc ? `${enc.keyVersion}.${enc.ciphertext}` : null,
    verifier_iv: enc?.iv ?? null,
    verifier_tag: enc?.authTag ?? null,
    return_to: safeReturnTo(input.returnTo),
  });
  if (error) throw new Error("Couldn't start the connection. Please try again.");
  // Spent states are purged daily by pg_cron (magic_github_purge_expired).
  return state;
}

export type ConsumedState = { mode: OAuthStateMode; verifier: string | null; returnTo: string };

/** Atomically use a state. Returns null if unknown, used, expired, or not this user's. */
export async function consumeOAuthState(input: {
  state: string;
  accountId: string;
  userId: string;
  provider: string;
}): Promise<ConsumedState | null> {
  if (!/^[A-Za-z0-9_-]{20,128}$/.test(input.state)) return null;
  const stateHash = sha256Hex(input.state);
  const admin = createAdminClient();
  const { data } = await admin
    .from("magic_oauth_states")
    .update({ used_at: new Date().toISOString() })
    .eq("state_hash", stateHash)
    .eq("account_id", input.accountId)
    .eq("user_id", input.userId)
    .eq("provider", input.provider)
    .is("used_at", null)
    .gt("expires_at", new Date().toISOString())
    .select("mode, verifier_cipher, verifier_iv, verifier_tag, return_to")
    .maybeSingle();
  if (!data) return null;
  let verifier: string | null = null;
  if (data.verifier_cipher && data.verifier_iv && data.verifier_tag) {
    const raw = String(data.verifier_cipher);
    const dot = raw.indexOf(".");
    try {
      verifier = decryptSecret(
        { keyVersion: Number(raw.slice(0, dot)), ciphertext: raw.slice(dot + 1), iv: data.verifier_iv, authTag: data.verifier_tag },
        verifierAad(stateHash)
      );
    } catch {
      return null;
    }
  }
  return { mode: (data.mode as OAuthStateMode) ?? "authorize", verifier, returnTo: safeReturnTo(data.return_to) };
}
