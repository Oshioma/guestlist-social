import "server-only";
// Launch readiness for the platform admin page: a checklist of what must be in
// place before public sign-up opens. Names of settings only, never values.
import { createAdminClient } from "@/lib/supabase/admin";
import { encryptionConfigured } from "../crypto";
import { magicSignupEnabled } from "./flags";
import { captchaDisabled } from "@/lib/auth/turnstile";
import { billingLive, billingMissingEnv } from "./entitlements";
import { allProviderActivations } from "../providers/registry";

/** Every pg_cron job the Magic migrations schedule. */
export const MAGIC_CRON_JOBS = [
  "magic-github-purge-expired",
  "magic-health-hourly",
  "magic-mcp-purge-expired",
  "magic-purge-expired",
  "magic-retention-daily",
  "magic-usage-retention-daily",
  "magic-vercel-purge-expired",
  "magic-workflow-tick",
] as const;

export type ReadinessItem = { key: string; label: string; state: "ok" | "missing" | "optional"; detail: string };

type DbReadiness = { pg_cron: boolean; call_app_cron: boolean; cron_jobs: { name: string; schedule: string; active: boolean }[]; tables: number };

const set = (name: string) => !!process.env[name]?.trim();

/** Pure: build the checklist from the environment and the database report. */
export function readinessChecklist(db: DbReadiness | null, env: { set: (name: string) => boolean } = { set }): ReadinessItem[] {
  const items: ReadinessItem[] = [];
  const add = (key: string, label: string, ok: boolean, detail: string, optional = false) =>
    items.push({ key, label, state: ok ? "ok" : optional ? "optional" : "missing", detail });

  add("db", "Magic database tables", !!db && db.tables >= 30, db ? `${db.tables} magic_* tables` : "Couldn't read the database report (migration 20261221 not applied?)");
  const jobs = new Map((db?.cron_jobs ?? []).map((j) => [j.name, j]));
  const missingJobs = MAGIC_CRON_JOBS.filter((n) => !jobs.get(n)?.active);
  add("cron", "Scheduled jobs (pg_cron)", !!db?.pg_cron && !!db?.call_app_cron && missingJobs.length === 0, missingJobs.length ? `Missing or paused: ${missingJobs.join(", ")}` : `${MAGIC_CRON_JOBS.length} jobs active`);
  add("cron-secret", "CRON_SECRET (cron → app calls)", env.set("CRON_SECRET"), "Needed by /api/magic/cron/*");
  add("encryption", "MAGIC_ENCRYPTION_KEY", encryptionConfigured(), "Encrypts every stored provider token");
  const captchaOk = env.set("CAPTCHA_PROVIDER") ? true : env.set("TURNSTILE_SECRET_KEY") && env.set("NEXT_PUBLIC_TURNSTILE_SITE_KEY");
  add("captcha", "Sign-up CAPTCHA (Turnstile)", captchaDisabled() || !!captchaOk, captchaDisabled() ? "Explicitly disabled (CAPTCHA_PROVIDER=none)" : "TURNSTILE_SECRET_KEY + NEXT_PUBLIC_TURNSTILE_SITE_KEY; without them sign-up refuses");
  for (const a of allProviderActivations()) {
    const optional = a.provider === "stripe";
    add(`provider-${a.provider}`, `Provider: ${a.provider}`, a.status === "available", a.missingEnv.length ? `Missing ${a.missingEnv.join(", ")}` : "Configured", optional);
  }
  add("billing", "Magic billing (Stripe)", billingLive(), billingLive() ? "Live" : `Optional until you charge: ${billingMissingEnv().join(", ")}`, true);
  add("signup", "Public sign-up (MAGIC_SIGNUP_ENABLED)", magicSignupEnabled(), magicSignupEnabled() ? "Open" : "Closed. Set MAGIC_SIGNUP_ENABLED=true when everything above is ready", true);
  return items;
}

export async function launchReadiness(): Promise<ReadinessItem[]> {
  let db: DbReadiness | null = null;
  try {
    const { data, error } = await createAdminClient().rpc("magic_readiness");
    if (!error && data && typeof data === "object") db = data as DbReadiness;
  } catch {
    db = null;
  }
  return readinessChecklist(db);
}
