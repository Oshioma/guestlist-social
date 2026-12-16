import { NextResponse } from "next/server";
import { handleWebhookRequest } from "@/lib/magic/server/billing";

// POST /api/magic/stripe/webhook
//
// Magic Setup's own Stripe endpoint (separate from Guestlist's
// /api/stripe/webhook, with its own signing secret MAGIC_STRIPE_WEBHOOK_SECRET).
// The only writer of a paid Magic entitlement. Reads the raw body: never parse
// before verifying the signature.
//
// Subscribe it in Stripe to: checkout.session.completed,
// customer.subscription.created / updated / deleted / paused / resumed,
// invoice.payment_failed.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function POST(req: Request) {
  const { status, body } = await handleWebhookRequest(req);
  return NextResponse.json(body, { status });
}
