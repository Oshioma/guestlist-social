// Pure helpers for Vercel domains and the Vercel registrar (Stage 7).
// No network here: lib/magic/server/domains.ts makes the calls.
//
// Endpoints (checked against https://openapi.vercel.sh on 2026-12-12):
//   POST   /v10/projects/{id}/domains                 add (name, redirect, redirectStatusCode)
//   GET    /v9/projects/{id}/domains/{domain}         verified + verification challenges
//   POST   /v9/projects/{id}/domains/{domain}/verify  re-check the TXT challenge
//   DELETE /v9/projects/{id}/domains/{domain}         remove from the project
//   GET    /v6/domains/{domain}/config                misconfigured, recommendedIPv4/CNAME
//   GET    /v5/domains/{domain}/records, POST /v2/domains/{domain}/records   Vercel DNS
//   GET    /v1/registrar/domains/{domain}/availability | /price | /contact-info/schema
//   POST   /v1/registrar/domains/{domain}/buy          { autoRenew, years, expectedPrice, contactInformation }
//   GET    /v1/registrar/orders/{orderId}

import { z } from "zod";

export type VVerification = { type: string; domain: string; value: string; reason: string };
export type VProjectDomain = {
  name: string;
  apexName: string;
  verified: boolean;
  redirect?: string | null;
  redirectStatusCode?: number | null;
  verification?: VVerification[];
};
export type VDomainConfig = {
  misconfigured: boolean;
  configuredBy?: string | null;
  recommendedIPv4?: { rank: number; value: string[] }[];
  recommendedCNAME?: { rank: number; value: string }[];
};

/** One record the customer (or Magic, on Vercel DNS) adds. `host` is relative to the apex: "@", "www", "_vercel". */
export type DomainInstruction = { type: "A" | "CNAME" | "TXT"; host: string; fqdn: string; value: string; purpose: string };

const strip = (s: string) => s.trim().replace(/\.$/, "").toLowerCase();

export function relativeHost(fqdn: string, apex: string): string {
  const f = strip(fqdn);
  const a = strip(apex);
  if (f === a) return "@";
  return f.endsWith(`.${a}`) ? f.slice(0, -(a.length + 1)) : f;
}

function best<T extends { rank: number }>(list: T[] | undefined): T | null {
  if (!list?.length) return null;
  return [...list].sort((x, y) => x.rank - y.rank)[0] ?? null;
}

/** Exactly what needs adding for this address, from Vercel's own answer (never hard-coded IPs). */
export function dnsInstructions(hostname: string, apex: string, pd: Pick<VProjectDomain, "verified" | "verification"> | null, cfg: VDomainConfig | null): DomainInstruction[] {
  const out: DomainInstruction[] = [];
  if (pd && !pd.verified) {
    for (const v of pd.verification ?? []) {
      if (String(v.type).toUpperCase() !== "TXT" || !v.domain || !v.value) continue;
      out.push({ type: "TXT", host: relativeHost(v.domain, apex), fqdn: strip(v.domain), value: v.value, purpose: "Proves the domain is yours (it's in use on another Vercel account or project)." });
    }
  }
  if (cfg?.misconfigured) {
    if (strip(hostname) === strip(apex)) {
      const ip = best(cfg.recommendedIPv4)?.value?.[0];
      if (ip && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) out.push({ type: "A", host: "@", fqdn: strip(hostname), value: ip, purpose: "Points your domain at your website." });
    } else {
      const cname = best(cfg.recommendedCNAME)?.value;
      if (cname) out.push({ type: "CNAME", host: relativeHost(hostname, apex), fqdn: strip(hostname), value: strip(cname), purpose: "Points this address at your website." });
    }
  }
  return out;
}

export type DomainState = "connected" | "needs_records" | "needs_verification";

export function domainState(pd: Pick<VProjectDomain, "verified"> | null, cfg: Pick<VDomainConfig, "misconfigured"> | null): DomainState {
  if (pd && !pd.verified) return "needs_verification";
  if (!cfg || cfg.misconfigured) return "needs_records";
  return "connected";
}

// ── Registrar ───────────────────────────────────────────────────────────────

export type DomainPrice = { years: number; purchase: number | null; renewal: number | null };

const money = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0.01 && v < 1_000_000 ? Math.round(v * 100) / 100 : null);

export function parsePrice(data: unknown): DomainPrice {
  const d = (data ?? {}) as Record<string, unknown>;
  const years = typeof d.years === "number" && d.years >= 1 && d.years <= 10 ? d.years : 1;
  return { years, purchase: money(d.purchasePrice), renewal: money(d.renewalPrice) };
}

export function formatUsd(n: number): string {
  return `$${n.toFixed(2)}`;
}

/** Contact details Vercel needs to register a domain (sent to the registry, so they must be real). */
export const ContactSchema = z.object({
  firstName: z.string().trim().min(1, "Enter a first name").max(100),
  lastName: z.string().trim().min(1, "Enter a last name").max(100),
  email: z.string().trim().email("Enter a valid email address").max(254),
  phone: z
    .string()
    .trim()
    .transform((s) => s.replace(/[\s().-]/g, ""))
    .refine((s) => /^\+[1-9]\d{6,14}$/.test(s), "Enter the phone number with its country code, e.g. +44 20 7946 0958"),
  companyName: z.string().trim().max(200).optional().transform((s) => (s ? s : undefined)),
  address1: z.string().trim().min(1, "Enter the street address").max(200),
  address2: z.string().trim().max(200).optional().transform((s) => (s ? s : undefined)),
  city: z.string().trim().min(1, "Enter the town or city").max(100),
  state: z.string().trim().min(1, "Enter the county, state or region").max(100),
  zip: z.string().trim().min(1, "Enter the postcode").max(20),
  country: z
    .string()
    .trim()
    .toUpperCase()
    .refine((s) => /^[A-Z]{2}$/.test(s), "Choose a country"),
});
export type ContactInfo = z.infer<typeof ContactSchema>;

/** What Vercel's contact-info schema says about extra, TLD-specific fields. Unknown shapes count as "needs more". */
export function needsExtraContactInfo(schema: unknown): boolean {
  if (schema === null || schema === undefined) return false;
  if (typeof schema !== "object") return true;
  const s = schema as { properties?: Record<string, unknown>; required?: unknown[] };
  if (Array.isArray(s.required) && s.required.length > 0) return true;
  const props = s.properties && typeof s.properties === "object" ? Object.keys(s.properties) : [];
  if (props.length === 0) return false;
  // The schema may describe { additional: {...} }; only required inner fields matter.
  const additional = (s.properties as Record<string, { required?: unknown[] }>).additional;
  if (additional && Array.isArray(additional.required) && additional.required.length > 0) return true;
  return false;
}

const BUY_ERRORS: Record<string, string> = {
  expected_price_mismatch: "The price changed since you approved it. Nothing was bought or charged. Check the new price and ask again.",
  domain_not_available: "Someone else registered that domain first. Nothing was bought or charged.",
  additional_contact_info_required: "This kind of domain needs extra registration details that Magic can't collect yet. Nothing was bought. Try a .com, .co or .net, or buy it on vercel.com/domains and connect it here.",
  invalid_additional_contact_info: "The registry didn't accept the registration details. Nothing was bought.",
  tld_not_supported: "Vercel can't register that kind of domain. Nothing was bought.",
  domain_too_short: "That name is too short to register. Nothing was bought.",
  order_too_expensive: "Vercel refused the order because the price is too high. Nothing was bought.",
  language_code_required: "International (accented) domains aren't supported by Magic yet. Nothing was bought.",
  not_authorized_for_scope: "Magic's Vercel access doesn't include buying domains. Nothing was bought. Buy it on vercel.com/domains and connect it here.",
  forbidden: "Vercel didn't allow this purchase (check the payment method on your Vercel account). Nothing was bought.",
};

export function buyErrorMessage(code: string | null, status: number): string | null {
  if (code && BUY_ERRORS[code]) return BUY_ERRORS[code];
  if (status === 402) return "Vercel needs a valid payment method on your account before it can buy a domain. Nothing was bought.";
  return null;
}

export type OrderState = "pending" | "completed" | "failed";

export function orderState(data: unknown, domain: string): { state: OrderState; error: string | null } {
  const d = (data ?? {}) as { status?: string; domains?: { domainName?: string; status?: string; error?: unknown }[]; error?: unknown };
  const item = (d.domains ?? []).find((x) => strip(String(x.domainName ?? "")) === strip(domain));
  const s = item?.status ?? d.status;
  if (s === "completed") return { state: "completed", error: null };
  if (s === "failed" || s === "refunded" || s === "refund-failed") {
    const raw = item?.error ?? d.error;
    const msg = typeof raw === "string" ? raw : raw && typeof raw === "object" && typeof (raw as { message?: unknown }).message === "string" ? String((raw as { message: string }).message) : null;
    return { state: "failed", error: (msg ?? (s === "failed" ? "The registration failed." : "The order was refunded.")).slice(0, 300) };
  }
  return { state: "pending", error: null };
}
