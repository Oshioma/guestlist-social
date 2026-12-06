// Domain helpers for Magic Setup: pure functions, safe on client and server.
//
// Vercel is the primary domain/DNS provider. There are three workflows:
//
//   A  vercel_url    No domain yet. Deploy on the free *.vercel.app address now;
//                    offer to register a domain later.
//   B  external_dns  Owns a domain whose DNS is hosted elsewhere (GoDaddy,
//                    Namecheap, …). Detect the provider and guide the customer to
//                    add Vercel's records there. Offer, never require, a move to
//                    Vercel nameservers.
//   C  vercel_dns    Domain already on Vercel nameservers. Magic can automate
//                    records, redirects, SSL checks and email DNS via the API.
//
// Nothing here talks to the network. Live lookups are in lib/magic/dns/detect.ts.

export type DomainWorkflow = "vercel_url" | "external_dns" | "vercel_dns";

export const DOMAIN_WORKFLOW_COPY: Record<DomainWorkflow, { label: string; plain: string }> = {
  vercel_url: {
    label: "Free Vercel address",
    plain:
      "Your website goes live straight away on a free address ending in .vercel.app. You can add your own domain at any time.",
  },
  external_dns: {
    label: "Your domain, managed elsewhere",
    plain:
      "Your domain stays where it is. Magic tells you exactly which records to add at your current provider and checks them for you. You can move it to Vercel later if you want everything automated.",
  },
  vercel_dns: {
    label: "Your domain, on Vercel",
    plain:
      "Your domain already uses Vercel, so Magic can set up the address, www redirect, security certificate and email records for you.",
  },
};

// Common multi-label public suffixes. A complete answer needs the Public
// Suffix List; this covers the suffixes our customers most often use, and the
// Vercel API is the final authority on apex vs subdomain when we add a domain.
const MULTI_LABEL_SUFFIXES = new Set([
  "co.uk", "org.uk", "me.uk", "ltd.uk", "plc.uk", "ac.uk", "gov.uk",
  "com.au", "net.au", "org.au", "co.nz", "org.nz", "co.za", "com.br",
  "com.mx", "co.jp", "co.in", "com.sg", "com.hk", "co.il", "com.tr",
  "com.ng", "com.gh", "co.ke",
]);

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/**
 * Normalise what a beginner types ("https://www.MyShop.com/about") into a bare
 * hostname ("www.myshop.com"), or null if it isn't a plausible public domain.
 * Rejects IPs, localhost, single labels and anything with credentials or ports.
 */
export function normalizeHostname(input: string | null | undefined): string | null {
  if (!input) return null;
  let s = input.trim().toLowerCase();
  if (!s || s.length > 300) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, ""); // scheme
  if (s.includes("@")) return null; // user-info is never legitimate here
  s = s.split(/[/?#]/)[0] ?? "";
  if (s.includes(":")) return null; // ports / IPv6
  s = s.replace(/\.$/, "");
  if (s.length < 3 || s.length > 253) return null;
  const labels = s.split(".");
  if (labels.length < 2) return null;
  if (!labels.every((l) => LABEL.test(l))) return null;
  const tld = labels[labels.length - 1];
  if (/^\d+$/.test(tld)) return null; // IPv4-looking
  if (!/^[a-z]{2,63}$/.test(tld) && !/^xn--[a-z0-9-]+$/.test(tld)) return null;
  if (s === "localhost" || s.endsWith(".localhost") || s.endsWith(".local") || s.endsWith(".internal")) {
    return null;
  }
  return s;
}

/** The registrable ("apex") domain for a hostname: www.shop.co.uk → shop.co.uk. */
export function apexDomain(hostname: string): string {
  const labels = hostname.split(".");
  const lastTwo = labels.slice(-2).join(".");
  const take = MULTI_LABEL_SUFFIXES.has(lastTwo) ? 3 : 2;
  return labels.slice(-take).join(".");
}

export function isApex(hostname: string): boolean {
  return apexDomain(hostname) === hostname;
}

/** True for a hostname Vercel itself provides (no DNS work needed). */
export function isVercelProvidedHost(hostname: string): boolean {
  return hostname === "vercel.app" || hostname.endsWith(".vercel.app");
}

const VERCEL_NAMESERVER = /(^|\.)vercel-dns\.com\.?$/i;

/** All nameservers are Vercel's → workflow C. */
export function usesVercelNameservers(nameservers: readonly string[]): boolean {
  return nameservers.length > 0 && nameservers.every((ns) => VERCEL_NAMESERVER.test(ns.trim()));
}

// Recognisable nameserver patterns → a friendly provider label for guidance.
// Ordered; first match wins. Unknown providers are still supported (generic
// instructions), this only improves the wording.
const DNS_PROVIDER_PATTERNS: { pattern: RegExp; label: string; id: string }[] = [
  { pattern: /vercel-dns\.com\.?$/i, label: "Vercel", id: "vercel" },
  { pattern: /domaincontrol\.com\.?$/i, label: "GoDaddy", id: "godaddy" },
  { pattern: /registrar-servers\.com\.?$/i, label: "Namecheap", id: "namecheap" },
  { pattern: /cloudflare\.com\.?$/i, label: "Cloudflare", id: "cloudflare" },
  { pattern: /awsdns-\d+\./i, label: "Amazon Route 53", id: "route53" },
  { pattern: /(googledomains|google)\.com\.?$/i, label: "Google / Squarespace Domains", id: "google" },
  { pattern: /squarespacedns\.com\.?$/i, label: "Squarespace", id: "squarespace" },
  { pattern: /(ui-dns|ionos)\./i, label: "IONOS", id: "ionos" },
  { pattern: /porkbun\.com\.?$/i, label: "Porkbun", id: "porkbun" },
  { pattern: /gandi\.net\.?$/i, label: "Gandi", id: "gandi" },
  { pattern: /hover\.com\.?$/i, label: "Hover", id: "hover" },
  { pattern: /wixdns\.net\.?$/i, label: "Wix", id: "wix" },
  { pattern: /(name-services|enom)\.com\.?$/i, label: "Enom", id: "enom" },
  { pattern: /dnsimple\.com\.?$/i, label: "DNSimple", id: "dnsimple" },
  { pattern: /azure-dns\./i, label: "Azure DNS", id: "azure" },
  { pattern: /nsone\.net\.?$/i, label: "NS1", id: "ns1" },
  { pattern: /123-reg\.co\.uk\.?$/i, label: "123 Reg", id: "123reg" },
  { pattern: /hostinger\./i, label: "Hostinger", id: "hostinger" },
  { pattern: /bluehost\.com\.?$/i, label: "Bluehost", id: "bluehost" },
];

export type DnsProviderGuess = { id: string; label: string };

export function identifyDnsProvider(nameservers: readonly string[]): DnsProviderGuess | null {
  for (const ns of nameservers) {
    for (const p of DNS_PROVIDER_PATTERNS) {
      if (p.pattern.test(ns.trim())) return { id: p.id, label: p.label };
    }
  }
  return null;
}

/** Decide the domain workflow from what we know. */
export function classifyDomainWorkflow(args: {
  hasDomain: boolean;
  nameservers?: readonly string[] | null;
}): DomainWorkflow {
  if (!args.hasDomain) return "vercel_url";
  if (args.nameservers && usesVercelNameservers(args.nameservers)) return "vercel_dns";
  return "external_dns";
}

/** The canonical pair for an apex domain: apex + www, one redirecting to the other. */
export function canonicalPair(
  hostname: string,
  prefer: "apex" | "www" = "apex"
): { canonical: string; redirectFrom: string | null } {
  const apex = apexDomain(hostname);
  if (hostname !== apex && hostname !== `www.${apex}`) {
    // A real subdomain (shop.example.com): no www pair.
    return { canonical: hostname, redirectFrom: null };
  }
  return prefer === "apex"
    ? { canonical: apex, redirectFrom: `www.${apex}` }
    : { canonical: `www.${apex}`, redirectFrom: apex };
}

// Record types that must survive a nameserver move untouched: losing these
// breaks email or third-party verifications.
export const CRITICAL_RECORD_TYPES = ["MX", "TXT", "CNAME", "SRV", "CAA"] as const;

export type DnsRecord = { type: string; name: string; value: string; ttl?: number; priority?: number };

/**
 * Compare a pre-migration snapshot with what the new provider serves. Returns
 * every record from `before` that is missing in `after` — the nameserver move
 * must not be approved while anything critical is in this list.
 */
export function missingRecords(before: readonly DnsRecord[], after: readonly DnsRecord[]): DnsRecord[] {
  const key = (r: DnsRecord) =>
    `${r.type.toUpperCase()}|${r.name.toLowerCase().replace(/\.$/, "")}|${r.value.trim().replace(/\.$/, "").toLowerCase()}`;
  const have = new Set(after.map(key));
  return before.filter((r) => !have.has(key(r)));
}

export function isEmailRecord(r: DnsRecord): boolean {
  const t = r.type.toUpperCase();
  if (t === "MX") return true;
  if (t !== "TXT" && t !== "CNAME") return false;
  const v = r.value.toLowerCase();
  const n = r.name.toLowerCase();
  return (
    v.startsWith("v=spf1") ||
    v.startsWith("v=dmarc1") ||
    v.includes("dkim") ||
    n.includes("_domainkey") ||
    n.startsWith("_dmarc")
  );
}
