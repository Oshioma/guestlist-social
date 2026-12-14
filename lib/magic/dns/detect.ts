// Read-only DNS lookups over DNS-over-HTTPS, used to detect where a customer's
// domain is hosted (workflow B vs C) and to verify records they add.
//
// SSRF-safe by construction: the only host ever contacted is the fixed resolver
// below. The customer-supplied name goes in as a validated query parameter,
// never as a URL.

import "server-only";
import { normalizeHostname, apexDomain, identifyDnsProvider, usesVercelNameservers, type DnsProviderGuess } from "../domains";

const RESOLVER = "https://dns.google/resolve";
const TIMEOUT_MS = 4_000;

type DohAnswer = { name: string; type: number; TTL: number; data: string };
type DohResponse = { Status: number; Answer?: DohAnswer[] };

const TYPE_CODES: Record<string, number> = { A: 1, NS: 2, CNAME: 5, MX: 15, TXT: 16, AAAA: 28, CAA: 257 };

export async function resolveRecords(name: string, type: keyof typeof TYPE_CODES): Promise<string[]> {
  const host = normalizeHostname(name);
  if (!host) throw new Error("Invalid domain name");
  const url = new URL(RESOLVER);
  url.searchParams.set("name", host);
  url.searchParams.set("type", type);
  const res = await fetch(url, {
    headers: { accept: "application/dns-json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cache: "no-store",
    redirect: "error",
  });
  if (!res.ok) throw new Error(`DNS lookup failed (${res.status})`);
  const body = (await res.json()) as DohResponse;
  // Status 3 = NXDOMAIN; treat as "no records".
  if (body.Status !== 0) return [];
  return (body.Answer ?? [])
    .filter((a) => a.type === TYPE_CODES[type])
    .map((a) => a.data.replace(/^"|"$/g, "").replace(/\.$/, ""));
}

export type DnsDetection = {
  hostname: string;
  apex: string;
  registered: boolean;
  nameservers: string[];
  provider: DnsProviderGuess | null;
  usesVercel: boolean;
  /** Customer-facing explanation. */
  summary: string;
};

/** Where is this domain's DNS hosted? Walks up from a subdomain to its apex. */
export async function detectDnsProvider(input: string): Promise<DnsDetection> {
  const hostname = normalizeHostname(input);
  if (!hostname) throw new Error("That doesn't look like a domain name.");
  const apex = apexDomain(hostname);

  let nameservers = await resolveRecords(hostname, "NS");
  if (nameservers.length === 0 && hostname !== apex) nameservers = await resolveRecords(apex, "NS");

  const provider = identifyDnsProvider(nameservers);
  const usesVercel = usesVercelNameservers(nameservers);
  const registered = nameservers.length > 0;

  let summary: string;
  if (!registered) {
    summary = `We couldn't find ${apex} on the internet. It may not be registered yet, or it was registered in the last few hours.`;
  } else if (usesVercel) {
    summary = `${apex} already uses Vercel, so Magic can set everything up for you automatically.`;
  } else if (provider) {
    summary = `${apex} is managed at ${provider.label}. Magic will show you exactly what to add there, or you can move it to Vercel so it's handled automatically.`;
  } else {
    summary = `${apex} is managed by another DNS provider. Magic will show you exactly what to add there.`;
  }

  return { hostname, apex, registered, nameservers, provider, usesVercel, summary };
}

/**
 * The DMARC policy TXT records for a domain (looked up at _dmarc.<apex>).
 * resolveRecords only takes ordinary host names, so the underscore label is
 * added here after the domain itself has been validated.
 */
export async function resolveDmarc(domain: string): Promise<string[]> {
  const host = normalizeHostname(domain);
  if (!host) throw new Error("Invalid domain name");
  const url = new URL(RESOLVER);
  url.searchParams.set("name", `_dmarc.${apexDomain(host)}`);
  url.searchParams.set("type", "TXT");
  const res = await fetch(url, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store", redirect: "error" });
  if (!res.ok) throw new Error(`DNS lookup failed (${res.status})`);
  const body = (await res.json()) as DohResponse;
  if (body.Status !== 0) return [];
  return (body.Answer ?? []).filter((a) => a.type === TYPE_CODES.TXT).map((a) => a.data.replace(/^"|"$/g, ""));
}

const LABEL_RE = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9])?$/;

/**
 * Records at <rel>.<apex>, where <rel> may contain underscore labels
 * (resend._domainkey, _dmarc, _vercel). The apex is validated as a host name
 * and every relative label separately; the resolver host stays fixed.
 */
export async function resolveAt(apex: string, rel: string, type: keyof typeof TYPE_CODES): Promise<string[]> {
  const host = normalizeHostname(apex);
  if (!host) throw new Error("Invalid domain name");
  const labels = rel ? rel.toLowerCase().split(".") : [];
  if (labels.length > 4 || !labels.every((l) => LABEL_RE.test(l))) throw new Error("Invalid record name");
  const url = new URL(RESOLVER);
  url.searchParams.set("name", [...labels, host].join("."));
  url.searchParams.set("type", type);
  const res = await fetch(url, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store", redirect: "error" });
  if (!res.ok) throw new Error(`DNS lookup failed (${res.status})`);
  const body = (await res.json()) as DohResponse;
  if (body.Status !== 0) return [];
  return (body.Answer ?? []).filter((a) => a.type === TYPE_CODES[type]).map((a) => a.data.replace(/^"|"$/g, "").replace(/\.$/, ""));
}
