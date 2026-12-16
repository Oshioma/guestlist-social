// Stripe on a customer's website (Stage 9, optional integration).
//
// The owner pastes their Stripe keys into a form on the website's Payments
// page. Magic checks them with Stripe (GET https://api.stripe.com/v1/account,
// fixed host), then saves them as environment variables on the website's
// Vercel project: STRIPE_SECRET_KEY (secret: production + preview) and
// NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY (public: every environment). Magic keeps
// only the Stripe account id, its name and the mode, never the keys. Claude
// can read the status but never handles the keys.

import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { checkStripeKeys, describeKey, STRIPE_ENV, type StripeMode } from "../payments-rules";
import { MagicError, getProject, type Actor } from "./projects";
import { envSetByOthers, setProjectEnv, hostingTarget } from "./vercel";
import { audit } from "./audit";

const STRIPE_ACCOUNT_URL = "https://api.stripe.com/v1/account";

export type PaymentsStatus = {
  connected: boolean;
  account: { id: string; name: string | null; mode: StripeMode; keyKind: string; connectedAt: string } | null;
  envNames: { name: string; environment: string; visibility: string }[];
  onVercel: boolean;
};

type StripeResourceRow = { id: string; external_id: string; external_name: string | null; metadata: Record<string, unknown>; created_at: string; updated_at: string };

async function stripeResource(actor: Actor, projectId: string): Promise<StripeResourceRow | null> {
  const { data } = await actor.supabase
    .from("magic_provider_resources")
    .select("id, external_id, external_name, metadata, created_at, updated_at")
    .eq("account_id", actor.accountId)
    .eq("project_id", projectId)
    .eq("provider", "stripe")
    .eq("resource_type", "account")
    .eq("status", "active")
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle<StripeResourceRow>();
  return data ?? null;
}

export async function getPaymentsStatus(actor: Actor, projectId: string): Promise<PaymentsStatus> {
  await getProject(actor, projectId);
  const [row, envs, hosting] = await Promise.all([
    stripeResource(actor, projectId),
    actor.supabase
      .from("magic_environment_variables")
      .select("name, environment, visibility")
      .eq("account_id", actor.accountId)
      .eq("project_id", projectId)
      .eq("source_provider", "stripe")
      .eq("status", "configured"),
    actor.supabase
      .from("magic_provider_resources")
      .select("id")
      .eq("account_id", actor.accountId)
      .eq("project_id", projectId)
      .eq("provider", "vercel")
      .eq("status", "active")
      .limit(1),
  ]);
  const m = row?.metadata ?? {};
  return {
    connected: Boolean(row),
    account: row
      ? {
          id: row.external_id,
          name: row.external_name,
          mode: m.mode === "live" ? "live" : "test",
          keyKind: describeKey(m.mode === "live" ? "live" : "test", m.restricted === true),
          connectedAt: row.updated_at,
        }
      : null,
    envNames: (envs.data ?? []) as PaymentsStatus["envNames"],
    onVercel: (hosting.data ?? []).length > 0,
  };
}

/** Ask Stripe who the key belongs to. 401 = not a real key. */
async function verifyWithStripe(secretKey: string, restricted: boolean): Promise<{ id: string; name: string | null }> {
  let res: Response;
  try {
    res = await fetch(STRIPE_ACCOUNT_URL, {
      headers: { Authorization: `Bearer ${secretKey}` },
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
  } catch {
    throw new MagicError("internal", "Couldn't reach Stripe to check the keys. Nothing was changed; try again in a minute.");
  }
  if (res.status === 401) throw new MagicError("validation", "Stripe didn't accept that secret key. Copy it again from Stripe's dashboard (Developers → API keys).");
  if (res.status === 403 && restricted) {
    // A restricted key without "Account: read" is still a real key.
    return { id: "restricted", name: null };
  }
  if (!res.ok) throw new MagicError("internal", `Stripe couldn't check the keys just now (status ${res.status}). Nothing was changed.`);
  const body = (await res.json().catch(() => ({}))) as { id?: unknown; settings?: { dashboard?: { display_name?: unknown } }; business_profile?: { name?: unknown } };
  const id = typeof body.id === "string" && /^acct_[A-Za-z0-9]{1,64}$/.test(body.id) ? body.id : null;
  if (!id) throw new MagicError("internal", "Stripe's answer didn't look right. Nothing was changed.");
  const rawName = body.settings?.dashboard?.display_name ?? body.business_profile?.name;
  const name = typeof rawName === "string" ? rawName.slice(0, 120) : null;
  return { id, name };
}

export type SaveKeysInput = { secretKey: string; publishableKey: string; allowLive: boolean; replaceExisting: boolean };

export async function saveStripeKeys(actor: Actor, projectId: string, input: SaveKeysInput): Promise<{ accountName: string; mode: StripeMode; configured: string[] }> {
  if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not change websites.");
  if (actor.via !== "user") throw new MagicError("forbidden", "Payment keys can only be added on the website, by a person.");
  const project = await getProject(actor, projectId);
  const check = checkStripeKeys(input);
  if (!check.ok) throw new MagicError("validation", check.message);

  if (!(await hostingTarget(actor, projectId))) throw new MagicError("validation", "Put this website on Vercel first. The keys are saved there.");
  const existing = await stripeResource(actor, projectId);
  if (!existing && !input.replaceExisting) {
    const others = await envSetByOthers(actor, projectId, STRIPE_ENV.secret, "stripe");
    if (others) {
      throw new MagicError("validation", `This website already has a ${STRIPE_ENV.secret} that Magic didn't add. Tick “Replace the existing keys” if you want Magic to overwrite it.`);
    }
  }

  const account = await verifyWithStripe(input.secretKey.trim(), check.restricted);
  const { configured } = await setProjectEnv(actor, projectId, [
    { key: STRIPE_ENV.secret, value: input.secretKey.trim(), targets: ["production", "preview"], secret: true, source: "stripe" },
    { key: STRIPE_ENV.publishable, value: input.publishableKey.trim(), targets: ["production", "preview", "development"], secret: false, source: "stripe" },
  ]);

  const admin = createAdminClient();
  const externalId = account.id === "restricted" ? `restricted-${check.mode}` : account.id;
  await admin
    .from("magic_provider_resources")
    .update({ status: "detached" })
    .eq("account_id", actor.accountId)
    .eq("project_id", projectId)
    .eq("provider", "stripe")
    .eq("resource_type", "account")
    .neq("external_id", externalId);
  const { error } = await admin.from("magic_provider_resources").upsert(
    {
      account_id: actor.accountId,
      project_id: projectId,
      provider: "stripe",
      resource_type: "account",
      external_id: externalId,
      external_name: account.name,
      external_url: account.id === "restricted" ? null : `https://dashboard.stripe.com/${check.mode === "test" ? "test/" : ""}dashboard`,
      status: "active",
      metadata: { mode: check.mode, restricted: check.restricted },
    },
    { onConflict: "project_id,provider,resource_type,external_id" }
  );
  if (error) console.error("magic stripe resource upsert failed:", error.message);

  await audit({
    accountId: actor.accountId,
    projectId,
    actorType: "user",
    actorUserId: actor.userId,
    action: "stripe.keys_saved",
    summary: `Added Stripe ${check.mode} keys to ${project.name} (${account.name ?? "Stripe account"}). Redeploy for the website to use them.`,
    details: { mode: check.mode, restricted: check.restricted, stripe_account: externalId, replaced_existing: input.replaceExisting },
  });
  return { accountName: account.name ?? (check.restricted ? "your Stripe account (restricted key)" : "your Stripe account"), mode: check.mode, configured };
}

/** Stop tracking. The keys stay on Vercel (remove them there, or roll them in Stripe). */
export async function forgetStripe(actor: Actor, projectId: string): Promise<void> {
  if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not change websites.");
  await getProject(actor, projectId);
  await createAdminClient()
    .from("magic_provider_resources")
    .update({ status: "detached" })
    .eq("account_id", actor.accountId)
    .eq("project_id", projectId)
    .eq("provider", "stripe")
    .eq("status", "active");
  await audit({
    accountId: actor.accountId,
    projectId,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "stripe.forgotten",
    summary: "Magic stopped tracking this website's Stripe account. The keys are still on Vercel.",
  });
}
