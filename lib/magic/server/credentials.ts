// Encrypted provider credentials (magic_credentials). Service role only: the
// table has no customer policies, and values never leave the server.
//
// Each ciphertext is bound (AES-GCM AAD) to account + kind + connection id,
// so a row copied to another account or connection fails to decrypt.

import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { credentialAad, decryptSecret, encryptSecret } from "../crypto";

export type CredentialKind = "access_token" | "refresh_token";

export async function putCredential(
  accountId: string,
  connectionId: string,
  kind: CredentialKind,
  value: string,
  expiresAt: Date | null
): Promise<void> {
  const admin = createAdminClient();
  const enc = encryptSecret(value, credentialAad(accountId, kind, connectionId));
  const row = {
    ciphertext: enc.ciphertext,
    iv: enc.iv,
    auth_tag: enc.authTag,
    key_version: enc.keyVersion,
    expires_at: expiresAt?.toISOString() ?? null,
    rotated_at: new Date().toISOString(),
    revoked_at: null,
  };
  const { data: existing } = await admin
    .from("magic_credentials")
    .select("id")
    .eq("account_id", accountId)
    .eq("connection_id", connectionId)
    .eq("kind", kind)
    .limit(1)
    .maybeSingle();
  const { error } = existing
    ? await admin.from("magic_credentials").update(row).eq("id", existing.id)
    : await admin.from("magic_credentials").insert({ ...row, account_id: accountId, connection_id: connectionId, kind, label: connectionId });
  if (error) throw new Error("Couldn't store the credential.");
}

export async function getCredential(
  accountId: string,
  connectionId: string,
  kind: CredentialKind
): Promise<{ value: string; expiresAt: Date | null } | null> {
  const admin = createAdminClient();
  const { data } = await admin
    .from("magic_credentials")
    .select("ciphertext, iv, auth_tag, key_version, expires_at")
    .eq("account_id", accountId)
    .eq("connection_id", connectionId)
    .eq("kind", kind)
    .is("revoked_at", null)
    .limit(1)
    .maybeSingle();
  if (!data) return null;
  try {
    const value = decryptSecret(
      { ciphertext: data.ciphertext, iv: data.iv, authTag: data.auth_tag, keyVersion: data.key_version },
      credentialAad(accountId, kind, connectionId)
    );
    return { value, expiresAt: data.expires_at ? new Date(data.expires_at) : null };
  } catch {
    // Wrong key or tampered row: treat as missing (the connection must be redone).
    return null;
  }
}

export async function deleteCredentials(accountId: string, connectionId: string): Promise<void> {
  const admin = createAdminClient();
  await admin.from("magic_credentials").delete().eq("account_id", accountId).eq("connection_id", connectionId);
}
