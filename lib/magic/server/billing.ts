// Magic Setup billing (Stage 9): Stripe Checkout, the customer portal and the
// webhook that is the ONLY writer of a paid entitlement.
//
// Same Stripe account as Guestlist Social (STRIPE_SECRET_KEY) but Magic has
// its own prices (MAGIC_STRIPE_PRICE_*), its own webhook endpoint and signing
// secret (MAGIC_STRIPE_WEBHOOK_SECRET) and its own customers, tagged with
// metadata.magic_account_id. Guestlist's webhook resolves teams by
// metadata.teamId or customer, so it ignores Magic's events, and Magic's
// webhook ignores any subscription that isn't on a Magic price.

import "server-only";
import Stripe from "stripe";
import { createAdminClient } from "@/lib/supabase/admin";
import { getMagicPlan, type MagicPlanId } from "../config/plans";
import {
  mapStripeStatus,
  planForPrice,
  priceForPlan,
  subscriptionPeriodEnd,
  shouldApplySubscription,
  isEntitled,
} from "../billing-rules";
import { billingLive } from "./entitlements";
import { MagicError } from "./projects";
import { audit } from "./audit";

const WEBHOOK_PROVIDER = "stripe_magic";

let cached: { key: string; client: Stripe } | null = null;

/** Magic's Stripe client: the shared key, the fetch HTTP client (works anywhere, and in tests). */
export function magicStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new MagicError("validation", "Billing isn't switched on yet.");
  if (!cached || cached.key !== key) {
    cached = { key, client: new Stripe(key, { httpClient: Stripe.createFetchHttpClient(), maxNetworkRetries: 1, timeout: 20_000 }) };
  }
  return cached.client;
}

type SubRow = {
  account_id: string;
  plan_id: string;
  status: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_price_id: string | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  comp_plan_id: string | null;
  comp_until: string | null;
  comp_reason: string | null;
};

const SUB_COLUMNS =
  "account_id, plan_id, status, stripe_customer_id, stripe_subscription_id, stripe_price_id, current_period_end, cancel_at_period_end, comp_plan_id, comp_until, comp_reason";

async function loadSub(accountId: string): Promise<SubRow | null> {
  const { data } = await createAdminClient().from("magic_subscriptions").select(SUB_COLUMNS).eq("account_id", accountId).maybeSingle<SubRow>();
  return data ?? null;
}

export type BillingOwner = { accountId: string; userId: string; email: string | null; role: "owner" | "admin" | "member" };

function assertOwner(who: BillingOwner) {
  if (who.role !== "owner") throw new MagicError("forbidden", "Only the workspace owner can change the plan or payment details.");
}

function assertLive() {
  if (!billingLive()) throw new MagicError("validation", "Paid plans aren't open yet.");
}

/** The account's Stripe customer, created once and remembered. */
async function ensureCustomer(who: BillingOwner, accountName: string): Promise<string> {
  const existing = await loadSub(who.accountId);
  if (existing?.stripe_customer_id) return existing.stripe_customer_id;
  const stripe = magicStripe();
  const customer = await stripe.customers.create(
    {
      name: accountName.slice(0, 120),
      ...(who.email ? { email: who.email } : {}),
      metadata: { magic_account_id: who.accountId, product: "magic_setup" },
    },
    { idempotencyKey: `magic-customer-${who.accountId}` }
  );
  const { error } = await createAdminClient()
    .from("magic_subscriptions")
    .upsert({ account_id: who.accountId, stripe_customer_id: customer.id }, { onConflict: "account_id" });
  if (error) throw new MagicError("internal", "Couldn't save your billing details. Try again.");
  return customer.id;
}

/**
 * Start a subscription. Returns the Stripe-hosted URL to send the owner to.
 * An account already paying is sent to the portal to switch plans instead,
 * so nobody ends up with two subscriptions.
 */
export async function startCheckout(who: BillingOwner, accountName: string, planId: string, origin: string): Promise<{ url: string; kind: "checkout" | "portal" }> {
  assertOwner(who);
  assertLive();
  const plan = getMagicPlan(planId);
  const price = priceForPlan(plan.id, process.env);
  if (plan.id !== planId || !price) throw new MagicError("validation", "Choose the Builder or Agency plan.");

  const sub = await loadSub(who.accountId);
  if (sub?.stripe_subscription_id && isEntitled(sub.status)) {
    return { url: await openPortal(who, origin), kind: "portal" };
  }

  const customer = await ensureCustomer(who, accountName);
  const session = await magicStripe().checkout.sessions.create({
    mode: "subscription",
    customer,
    line_items: [{ price, quantity: 1 }],
    client_reference_id: who.accountId,
    metadata: { magic_account_id: who.accountId, magic_plan: plan.id },
    subscription_data: { metadata: { magic_account_id: who.accountId, magic_plan: plan.id } },
    success_url: `${origin}/magic/billing?checkout=success`,
    cancel_url: `${origin}/magic/billing?checkout=canceled`,
  });
  if (!session.url) throw new MagicError("internal", "Stripe didn't return a checkout page. Try again.");
  await audit({
    accountId: who.accountId,
    actorType: "user",
    actorUserId: who.userId,
    action: "billing.checkout_started",
    summary: `Started checkout for the ${plan.name} plan`,
    details: { plan: plan.id },
  });
  return { url: session.url, kind: "checkout" };
}

/** Stripe's customer portal: change plan, update the card, cancel, invoices. */
export async function openPortal(who: BillingOwner, origin: string): Promise<string> {
  assertOwner(who);
  if (!process.env.STRIPE_SECRET_KEY) throw new MagicError("validation", "Billing isn't switched on yet.");
  const sub = await loadSub(who.accountId);
  if (!sub?.stripe_customer_id) throw new MagicError("validation", "There's no billing account yet. Choose a plan first.");
  const session = await magicStripe().billingPortal.sessions.create({ customer: sub.stripe_customer_id, return_url: `${origin}/magic/billing` });
  return session.url;
}

// ── Webhook ─────────────────────────────────────────────────────────────────

export type WebhookResult = { status: "processed" | "ignored" | "duplicate"; note?: string };

/** Verify the signature. Throws on a bad or missing signature. */
export async function verifyMagicWebhook(raw: string, signature: string): Promise<Stripe.Event> {
  const secret = process.env.MAGIC_STRIPE_WEBHOOK_SECRET;
  if (!secret) throw new MagicError("validation", "Webhook secret not configured.");
  return magicStripe().webhooks.constructEventAsync(raw, signature, secret);
}

async function digest(raw: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return Buffer.from(buf).toString("hex");
}

/**
 * Process one verified event at most once. A receipt row (provider, event id)
 * makes redelivery a no-op; a failed attempt is retried when Stripe redelivers.
 */
export async function handleMagicStripeEvent(event: Stripe.Event, raw: string): Promise<WebhookResult> {
  const admin = createAdminClient();
  const { data: prior } = await admin
    .from("magic_webhook_events")
    .select("status")
    .eq("provider", WEBHOOK_PROVIDER)
    .eq("event_id", event.id)
    .maybeSingle<{ status: string }>();
  if (prior && (prior.status === "processed" || prior.status === "ignored")) return { status: "duplicate" };
  if (!prior) {
    const { error } = await admin.from("magic_webhook_events").insert({
      provider: WEBHOOK_PROVIDER,
      event_id: event.id,
      event_type: event.type,
      status: "received",
      payload_digest: await digest(raw),
    });
    // A concurrent delivery of the same event won the insert: let it finish.
    if (error) return { status: "duplicate" };
  }

  try {
    const out = await dispatch(event);
    await admin
      .from("magic_webhook_events")
      .update({ status: out.status === "processed" ? "processed" : "ignored", account_id: out.accountId ?? null, processed_at: new Date().toISOString() })
      .eq("provider", WEBHOOK_PROVIDER)
      .eq("event_id", event.id);
    return { status: out.status, note: out.note };
  } catch (e) {
    await admin
      .from("magic_webhook_events")
      .update({ status: "failed", processed_at: new Date().toISOString() })
      .eq("provider", WEBHOOK_PROVIDER)
      .eq("event_id", event.id);
    throw e;
  }
}

type DispatchOut = { status: "processed" | "ignored"; accountId?: string; note?: string };

async function dispatch(event: Stripe.Event): Promise<DispatchOut> {
  switch (event.type) {
    case "checkout.session.completed": {
      const s = event.data.object as Stripe.Checkout.Session;
      if (s.mode !== "subscription" || !s.subscription) return { status: "ignored", note: "not a subscription checkout" };
      if (!s.metadata?.magic_account_id) return { status: "ignored", note: "not a Magic checkout" };
      const id = typeof s.subscription === "string" ? s.subscription : s.subscription.id;
      return syncSubscriptionById(id, event.created);
    }
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed": {
      const s = event.data.object as Stripe.Subscription;
      return syncSubscriptionById(s.id, event.created);
    }
    case "invoice.payment_failed": {
      const inv = event.data.object as Stripe.Invoice;
      const customer = typeof inv.customer === "string" ? inv.customer : inv.customer?.id;
      if (!customer) return { status: "ignored" };
      const { data } = await createAdminClient()
        .from("magic_subscriptions")
        .select("account_id")
        .eq("stripe_customer_id", customer)
        .maybeSingle<{ account_id: string }>();
      if (!data) return { status: "ignored", note: "not a Magic customer" };
      await audit({
        accountId: data.account_id,
        actorType: "system",
        action: "billing.payment_failed",
        outcome: "failure",
        summary: "A subscription payment failed. Stripe will retry; update the card on the Billing page.",
        details: { invoice: inv.id, attempt: inv.attempt_count ?? null },
      });
      return { status: "processed", accountId: data.account_id };
    }
    default:
      return { status: "ignored", note: "event type not used" };
  }
}

/**
 * Re-read the subscription from Stripe rather than trusting the event body:
 * events can arrive out of order, and the latest state is what counts.
 */
async function syncSubscriptionById(subscriptionId: string, eventCreated: number): Promise<DispatchOut> {
  const sub = await magicStripe().subscriptions.retrieve(subscriptionId);
  const priceId = sub.items?.data?.[0]?.price?.id ?? null;
  const plan: MagicPlanId | null = planForPrice(priceId, process.env);
  if (!plan) return { status: "ignored", note: "not a Magic price" };

  const customer = typeof sub.customer === "string" ? sub.customer : sub.customer?.id;
  if (!customer) return { status: "ignored", note: "no customer" };

  const admin = createAdminClient();
  const metaAccount = typeof sub.metadata?.magic_account_id === "string" ? sub.metadata.magic_account_id : null;
  const { data: byCustomer } = await admin.from("magic_subscriptions").select(SUB_COLUMNS).eq("stripe_customer_id", customer).maybeSingle<SubRow>();

  // The customer Magic created for an account (saved before checkout starts)
  // is the only anchor. Metadata alone never moves a plan onto an account:
  // anyone with access to the shared Stripe account could set it.
  const row = byCustomer;
  if (!row) return { status: "ignored", note: "not a Magic customer" };
  if (metaAccount && metaAccount !== row.account_id) return { status: "ignored", note: "account mismatch" };

  const status = mapStripeStatus(sub.status);
  if (!shouldApplySubscription(row, { id: sub.id, status })) return { status: "ignored", accountId: row.account_id, note: "older subscription" };

  const canceledAt = typeof sub.canceled_at === "number" ? new Date(sub.canceled_at * 1000).toISOString() : status === "canceled" ? new Date().toISOString() : null;
  const update = {
    plan_id: isEntitled(status) ? plan : "free",
    status,
    stripe_customer_id: customer,
    stripe_subscription_id: sub.id,
    stripe_price_id: priceId,
    current_period_end: subscriptionPeriodEnd(sub as unknown as Parameters<typeof subscriptionPeriodEnd>[0]),
    cancel_at_period_end: Boolean(sub.cancel_at_period_end),
    canceled_at: canceledAt,
    last_event_at: new Date(eventCreated * 1000).toISOString(),
  };
  const { error } = await admin.from("magic_subscriptions").update(update).eq("account_id", row.account_id);
  if (error) throw new Error(`magic_subscriptions update failed: ${error.message}`);

  if (row.plan_id !== update.plan_id || row.status !== status || row.cancel_at_period_end !== update.cancel_at_period_end) {
    const name = getMagicPlan(update.plan_id).name;
    await audit({
      accountId: row.account_id,
      actorType: "system",
      action: "billing.subscription_updated",
      summary:
        status === "canceled"
          ? "Subscription ended: the workspace is on the Free plan. Existing websites keep working."
          : update.cancel_at_period_end
            ? `${name} plan set to end at the close of the billing period`
            : `Plan is now ${name} (${status.replace("_", " ")})`,
      details: { from: row.plan_id, to: update.plan_id, status },
    });
  }
  return { status: "processed", accountId: row.account_id };
}

/**
 * The whole webhook request: configuration, signature, size, idempotent
 * processing. The route only turns the result into a response.
 */
export async function handleWebhookRequest(req: Request): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!process.env.STRIPE_SECRET_KEY || !process.env.MAGIC_STRIPE_WEBHOOK_SECRET) {
    return { status: 503, body: { error: "Magic billing is not configured." } };
  }
  const signature = req.headers.get("stripe-signature");
  if (!signature) return { status: 400, body: { error: "Missing signature." } };
  const raw = await req.text();
  if (raw.length > 1_000_000) return { status: 413, body: { error: "Payload too large." } };
  let event: Stripe.Event;
  try {
    event = await verifyMagicWebhook(raw, signature);
  } catch {
    return { status: 400, body: { error: "Invalid signature." } };
  }
  try {
    const result = await handleMagicStripeEvent(event, raw);
    return { status: 200, body: { received: true, result: result.status } };
  } catch (e) {
    // 500 so Stripe redelivers; processing is idempotent per event id.
    console.error("[magic/stripe/webhook] handler error:", e instanceof Error ? e.message : e);
    return { status: 500, body: { error: "Handler error." } };
  }
}
