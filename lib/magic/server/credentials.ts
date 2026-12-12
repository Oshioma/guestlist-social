// Encrypted provider credentials (magic_credentials). Service role only: the
// table has no customer policies, and values never leave the server.
//
// Each ciphertext is bound (AES-GCM AAD) to account + kind + connection id
// (+ project id when the credential belongs to one website), so a row copied
// to another account, connection or project fails to decrypt.

import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { credentialAad, decryptSecret, encryptSecret } from "../crypto";

export type CredentialKind = "access_token" | "refresh_token" | "db_password" | "api_key";

const scopeLabel = (connectionId: string, projectId?: string | null) => (projectId ? `${connectionId}:${projectId}` : connectionId);

async function findRow(accountId: string, connectionId: string, kind: CredentialKind, projectId: string | null | undefined, columns: string) {
  const admin = createAdminClient();
  const base = admin.from("magic_credentials").select(columns).eq("account_id", accountId).eq("connection_id", connectionId).eq("kind", kind).is("revoked_at", null);
  const q = projectId ? base.eq("project_id", projectId) : base.is("project_id", null);
  const { data } = await q.limit(1).maybeSingle();
  return data as Record<string, unknown> | null;
}

export async function putCredential(
  accountId: string,
  connectionId: string,
  kind: CredentialKind,
  value: string,
  expiresAt: Date | null,
  projectId?: string | null
): Promise<void> {
  const admin = createAdminClient();
  const enc = encryptSecret(value, credentialAad(accountId, kind, scopeLabel(connectionId, projectId)));
  const row = {
    ciphertext: enc.ciphertext,
    iv: enc.iv,
    auth_tag: enc.authTag,
    key_version: enc.keyVersion,
    expires_at: expiresAt?.toISOString() ?? null,
    rotated_at: new Date().toISOString(),
    revoked_at: null,
  };
  // Include revoked rows too, so a re-store reuses the row.
  const base = admin.from("magic_credentials").select("id").eq("account_id", accountId).eq("connection_id", connectionId).eq("kind", kind);
  const { data: existing } = await (projectId ? base.eq("project_id", projectId) : base.is("project_id", null)).limit(1).maybeSingle();
  const { error } = existing
    ? await admin.from("magic_credentials").update(row).eq("id", existing.id)
    : await admin
        .from("magic_credentials")
        .insert({ ...row, account_id: accountId, connection_id: connectionId, project_id: projectId ?? null, kind, label: scopeLabel(connectionId, projectId) });
  if (error) throw new Error("Couldn't store the credential.");
}

export async function getCredential(
  accountId: string,
  connectionId: string,
  kind: CredentialKind,
  projectId?: string | null
): Promise<{ value: string; expiresAt: Date | null } | null> {
  const data = await findRow(accountId, connectionId, kind, projectId, "ciphertext, iv, auth_tag, key_version, expires_at");
  if (!data) return null;
  try {
    const value = decryptSecret(
      { ciphertext: String(data.ciphertext), iv: String(data.iv), authTag: String(data.auth_tag), keyVersion: Number(data.key_version) },
      credentialAad(accountId, kind, scopeLabel(connectionId, projectId))
    );
    return { value, expiresAt: data.expires_at ? new Date(String(data.expires_at)) : null };
  } catch {
    // Wrong key or tampered row: treat as missing (the connection must be redone).
    return null;
  }
}

/** Remove a connection's sign-in tokens. Project-owned secrets (database passwords) are kept unless `includeProjectSecrets`. */
export async function deleteCredentials(accountId: string, connectionId: string, opts: { includeProjectSecrets?: boolean } = {}): Promise<void> {
  const admin = createAdminClient();
  let q = admin.from("magic_credentials").delete().eq("account_id", accountId).eq("connection_id", connectionId);
  if (!opts.includeProjectSecrets) q = q.is("project_id", null);
  await q;
}
