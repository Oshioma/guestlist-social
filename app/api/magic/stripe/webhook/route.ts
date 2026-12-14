import { NextResponse } from "next/server";
import { handleMagicStripeEvent, verifyMagicWebhook } from "@/lib/magic/server/billing";

// POST /api/magic/stripe/webhook
//
// Magic Setup's own Stripe endpoint (separate from Guestlist's
// /api/stripe/webhook, with its own signing secret). The only writer of a
// paid Magic entitlement. Raw body: never parse before verifying.
//
// Subscribe it in Stripe to: checkout.session.completed,
// customer.subscription.created / updated / deleted / paused / resumed,
// invoice.payment_failed.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function POST(req: Request) {
  if (!process.env.STRIPE_SECRET_KEY || !process.env.MAGIC_STRIPE_WEBHOOK_SECRET) {
    return NextResponse.json({ error: "Magic billing is not configured." }, { status: 503 });
  }
  const signature = req.headers.get("stripe-signature");
  if (!signature) return NextResponse.json({ error: "Missing signature." }, { status: 400 });

  const raw = await req.text();
  if (raw.length > 1_000_000) return NextResponse.json({ error: "Payload too large." }, { status: 413 });

  let event;
  try {
    event = await verifyMagicWebhook(raw, signature);
  } catch {
    return NextResponse.json({ error: "Invalid signature." }, { status: 400 });
  }

  try {
    const result = await handleMagicStripeEvent(event, raw);
    return NextResponse.json({ received: true, result: result.status });
  } catch (e) {
    // 500 so Stripe redelivers; processing is idempotent per event id.
    console.error("[magic/stripe/webhook] handler error:", e instanceof Error ? e.message : e);
    return NextResponse.json({ error: "Handler error." }, { status: 500 });
  }
}
