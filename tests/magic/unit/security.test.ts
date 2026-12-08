import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { redact, redactString, REDACTED } from "@/lib/magic/redact";

process.env.MAGIC_ENCRYPTION_KEY = randomBytes(32).toString("base64");

test("redactString masks known provider secret formats", () => {
  const samples = [
    "ghp_" + "a".repeat(36),
    "gho_" + "B".repeat(36),
    "github_pat_" + "c".repeat(40),
    "sk_live_" + "d".repeat(24),
    "re_" + "e".repeat(30),
    "sbp_" + "f".repeat(40),
    "eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.abcdefghijklmnop",
    "Bearer abcdefghijklmnop12345",
    "postgres://postgres:hunter2@db.example.co:5432/postgres",
  ];
  for (const s of samples) {
    const out = redactString(`token here: ${s} end`);
    assert.ok(out.includes(REDACTED), s);
    assert.ok(!out.includes(s), s);
  }
  assert.equal(redactString("nothing secret here"), "nothing secret here");
});

test("redact masks sensitive keys deeply and survives cycles", () => {
  const input: Record<string, unknown> = {
    name: "ok",
    access_token: "x",
    nested: { clientSecret: "y", list: [{ password: "z", fine: "visible" }] },
  };
  input.self = input;
  const out = redact(input) as Record<string, unknown>;
  assert.equal(out.name, "ok");
  assert.equal(out.access_token, REDACTED);
  const nested = out.nested as { clientSecret: string; list: { password: string; fine: string }[] };
  assert.equal(nested.clientSecret, REDACTED);
  assert.equal(nested.list[0].password, REDACTED);
  assert.equal(nested.list[0].fine, "visible");
  assert.equal(out.self, "[circular]");
});

test("AES-GCM round trip, AAD binding and tamper detection", async () => {
  const { encryptSecret, decryptSecret, credentialAad, pkceChallenge } = await import("@/lib/magic/crypto");
  const aad = credentialAad("acct-1", "access_token");
  const enc = encryptSecret("s3cret-value", aad);
  assert.notEqual(enc.ciphertext, "s3cret-value");
  assert.equal(decryptSecret(enc, aad), "s3cret-value");

  // Same plaintext encrypts differently each time (random IV).
  assert.notEqual(encryptSecret("s3cret-value", aad).ciphertext, enc.ciphertext);

  // Moved to another account's row → fails.
  assert.throws(() => decryptSecret(enc, credentialAad("acct-2", "access_token")));
  // Tampered ciphertext → fails.
  const bytes = Buffer.from(enc.ciphertext, "base64");
  bytes[0] ^= 0xff;
  assert.throws(() => decryptSecret({ ...enc, ciphertext: bytes.toString("base64") }, aad));

  // PKCE S256 = BASE64URL(SHA256(ASCII(verifier))), checked against an
  // independent Web Crypto computation.
  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW-gFWFAwJWk";
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const expected = Buffer.from(digest).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  assert.equal(pkceChallenge(verifier), expected);
  assert.match(pkceChallenge(verifier), /^[A-Za-z0-9_-]{43}$/);
});
