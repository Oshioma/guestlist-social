// Server-side credential encryption for Magic Setup.
//
// AES-256-GCM with a 96-bit random IV per secret and Additional Authenticated
// Data (AAD) binding each ciphertext to its row context (account + kind +
// label). A ciphertext copied into another account's row fails to decrypt.
//
// Keys live ONLY in the deployment environment, never in the database:
//   MAGIC_ENCRYPTION_KEY        base64 of 32 random bytes  (key version 1)
//   MAGIC_ENCRYPTION_KEY_V2 …   later versions for rotation
//   MAGIC_ENCRYPTION_KEY_CURRENT  the version new secrets use (default 1)
// Rotation: add a new versioned key, bump CURRENT, re-encrypt rows lazily
// (decrypt with their stored key_version, encrypt with current). Old keys are
// removed only after no row references their version.
//
// Generate a key:  node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"

import "server-only";
import { createCipheriv, createDecipheriv, randomBytes, createHash, timingSafeEqual } from "node:crypto";

export type EncryptedSecret = {
  ciphertext: string;
  iv: string;
  authTag: string;
  keyVersion: number;
};

function loadKey(version: number): Buffer {
  const name = version === 1 ? "MAGIC_ENCRYPTION_KEY" : `MAGIC_ENCRYPTION_KEY_V${version}`;
  const raw = process.env[name];
  if (!raw) throw new Error(`Magic encryption key ${name} is not configured`);
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error(`Magic encryption key ${name} must be 32 bytes (base64)`);
  return key;
}

export function currentKeyVersion(): number {
  const v = Number(process.env.MAGIC_ENCRYPTION_KEY_CURRENT ?? "1");
  return Number.isInteger(v) && v >= 1 ? v : 1;
}

export function encryptionConfigured(): boolean {
  try {
    loadKey(currentKeyVersion());
    return true;
  } catch {
    return false;
  }
}

export function encryptSecret(plaintext: string, aad: string): EncryptedSecret {
  const keyVersion = currentKeyVersion();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", loadKey(keyVersion), iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    ciphertext: ct.toString("base64"),
    iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
    keyVersion,
  };
}

export function decryptSecret(secret: EncryptedSecret, aad: string): string {
  const decipher = createDecipheriv("aes-256-gcm", loadKey(secret.keyVersion), Buffer.from(secret.iv, "base64"));
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(Buffer.from(secret.authTag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(secret.ciphertext, "base64")), decipher.final()]).toString(
    "utf8"
  );
}

/** AAD for a credential row. Keep stable: changing it orphans stored secrets. */
export function credentialAad(accountId: string, kind: string, label?: string | null): string {
  return `magic-credential:v1:${accountId}:${kind}:${label ?? ""}`;
}

/** One-way hash for tokens/states we only need to compare (OAuth state, approval tokens). */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function safeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** URL-safe random token (OAuth state, PKCE verifier). */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** PKCE S256 challenge for a verifier. */
export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}
