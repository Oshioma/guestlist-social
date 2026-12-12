// Vercel integration webhook signature: x-vercel-signature = hex
// HMAC-SHA1 of the raw body, keyed with the integration's client secret.
// (Verified against vercel.com/docs/webhooks, 2026-12-12.)

import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyVercelSignature(rawBody: string, header: string | null, clientSecret: string): boolean {
  if (!header || !clientSecret || !/^[0-9a-f]{40}$/.test(header)) return false;
  const expected = createHmac("sha1", clientSecret).update(rawBody, "utf8").digest("hex");
  return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(header, "hex"));
}
