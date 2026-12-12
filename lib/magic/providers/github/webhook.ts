// GitHub webhook signature check: X-Hub-Signature-256 = "sha256=" + hex
// HMAC-SHA256 of the raw body with the app's webhook secret.

import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyGithubSignature(rawBody: string, header: string | null, secret: string): boolean {
  if (!header || !header.startsWith("sha256=") || !secret) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  const got = header.slice("sha256=".length);
  if (!/^[0-9a-f]{64}$/i.test(got)) return false;
  return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(got, "hex"));
}
