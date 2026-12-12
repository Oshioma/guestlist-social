// Pure helpers for email sending through Resend: turn Resend's domain answer
// into exact DNS instructions, decide what is verified, and build the DMARC
// recommendation and the test email. No I/O, safe to unit test.
//
// Resend's domain records (verified against resend.com/docs, 2026-12-12):
//   { record: "SPF",  name: "send", type: "MX",  value: "feedback-smtp.<region>.amazonses.com", priority: 10 }
//   { record: "SPF",  name: "send", type: "TXT", value: "\"v=spf1 include:amazonses.com ~all\"" }
//   { record: "DKIM", name: "resend._domainkey", type: "TXT", value: "p=…" }
//   { record: "SPF",  name: "mail", type: "CNAME", value: "send.forge.rmta.net" }   ← optional Forge record
//   { record: "Tracking", name: "links.example.com", type: "CNAME", … }           ← only with tracking
// `name` is relative to the domain registered at Resend (sometimes a full
// name). Each record and the domain carry a status: not_started, pending,
// verified, partially_verified, partially_failed, failed, temporary_failure.

import { normalizeHostname, apexDomain } from "../../domains";

export type ResendRecord = {
  record?: string;
  name?: string;
  type?: string;
  ttl?: string | number;
  status?: string;
  value?: string;
  priority?: number;
};

export type ResendDomain = {
  id?: string;
  name?: string;
  status?: string;
  region?: string;
  created_at?: string;
  records?: ResendRecord[];
};

export type RecordState = "verified" | "pending" | "failed";

export type EmailRecord = {
  purpose: "spf" | "dkim" | "dmarc" | "optional";
  /** Why this record exists, in plain English. */
  label: string;
  type: "MX" | "TXT" | "CNAME";
  /** Relative to the zone apex ("@" for the apex itself), what most DNS panels ask for. */
  host: string;
  fqdn: string;
  value: string;
  priority: number | null;
  state: RecordState;
  /** Needed before emails can be sent (SPF + DKIM). DMARC and Forge are recommended only. */
  required: boolean;
};

export type EmailStatus = "pending" | "dns_required" | "verifying" | "verified" | "error";

export const RESEND_REGIONS = ["us-east-1", "eu-west-1", "sa-east-1", "ap-northeast-1"] as const;
export type ResendRegion = (typeof RESEND_REGIONS)[number];

const strip = (s: string) => s.trim().replace(/\.$/, "").toLowerCase();

/** The full DNS name for a Resend record name, given the domain registered at Resend. */
export function recordFqdn(name: string | undefined, domain: string): string {
  const n = strip(name ?? "");
  const d = strip(domain);
  if (!n || n === "@" || n === d) return d;
  if (n.endsWith(`.${d}`)) return n;
  return `${n}.${d}`;
}

/** Host relative to the zone apex: send.mail.shop.com with apex shop.com → "send.mail". */
export function hostInZone(fqdn: string, apex: string): string {
  const f = strip(fqdn);
  const a = strip(apex);
  if (f === a) return "@";
  return f.endsWith(`.${a}`) ? f.slice(0, -(a.length + 1)) : f;
}

/** TXT values come quoted from Resend; DNS panels want the bare text. */
export function unquoteTxt(v: string): string {
  const s = v.trim();
  return s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s;
}

export function recordState(raw: string | undefined): RecordState {
  if (raw === "verified") return "verified";
  if (raw === "failed") return "failed";
  return "pending";
}

const VALID_TYPES = new Set(["MX", "TXT", "CNAME"]);

/** Exactly which records to add, from Resend's own answer (nothing hard-coded). */
export function emailRecords(domain: ResendDomain, apex?: string): EmailRecord[] {
  const name = normalizeHostname(domain.name ?? "");
  if (!name) return [];
  const zone = apex ?? apexDomain(name);
  const out: EmailRecord[] = [];
  for (const r of domain.records ?? []) {
    const type = String(r.type ?? "").toUpperCase();
    if (!VALID_TYPES.has(type) || typeof r.value !== "string" || !r.value.trim()) continue;
    const kind = String(r.record ?? "").toUpperCase();
    const fqdn = recordFqdn(r.name, name);
    if (!normalizeHostname(fqdn.replace(/^_/, "x").replace(/\._/g, ".x"))) continue;
    const value = type === "TXT" ? unquoteTxt(r.value) : strip(r.value);
    const forge = type === "CNAME" && /forge/i.test(r.value);
    const purpose: EmailRecord["purpose"] = forge || kind === "TRACKING" ? "optional" : kind === "DKIM" ? "dkim" : kind === "SPF" ? "spf" : "optional";
    const label =
      purpose === "dkim"
        ? "Signs your emails so inboxes know they're really from you (DKIM)"
        : purpose === "spf"
          ? type === "MX"
            ? "Lets bounce reports come back to Resend (SPF)"
            : "Says Resend may send email for your domain (SPF)"
          : forge
            ? "Optional: Resend's extra sending route (not needed to send)"
            : "Optional: click and open tracking";
    out.push({
      purpose,
      label,
      type: type as EmailRecord["type"],
      host: hostInZone(fqdn, zone),
      fqdn,
      value: value.slice(0, 2048),
      priority: type === "MX" ? (typeof r.priority === "number" && r.priority >= 0 && r.priority <= 65535 ? r.priority : 10) : null,
      state: recordState(r.status),
      required: purpose === "spf" || purpose === "dkim",
    });
  }
  return out;
}

export const DMARC_RECOMMENDED = "v=DMARC1; p=none;";

/** DMARC lives on the organisational domain; p=none only reports, it never blocks mail. */
export function dmarcRecord(domain: string, present: boolean): EmailRecord {
  const apex = apexDomain(strip(domain));
  return {
    purpose: "dmarc",
    label: "Recommended: tells inboxes what to do with emails that fail the checks (DMARC)",
    type: "TXT",
    host: "_dmarc",
    fqdn: `_dmarc.${apex}`,
    value: DMARC_RECOMMENDED,
    priority: null,
    state: present ? "verified" : "pending",
    required: false,
  };
}

/** A TXT answer that is a DMARC policy. */
export function isDmarc(txt: string): boolean {
  return /^v=DMARC1\s*;/i.test(unquoteTxt(txt).trim());
}

export type CheckSummary = { spf: "pass" | "pending" | "fail"; dkim: "pass" | "pending" | "fail" };

export function checkSummary(records: readonly EmailRecord[]): CheckSummary {
  const of = (p: "spf" | "dkim") => {
    const rs = records.filter((r) => r.purpose === p);
    if (!rs.length) return "pending" as const;
    if (rs.some((r) => r.state === "failed")) return "fail" as const;
    return rs.every((r) => r.state === "verified") ? ("pass" as const) : ("pending" as const);
  };
  return { spf: of("spf"), dkim: of("dkim") };
}

/** Resend's domain status → Magic's, with the required records as the deciding vote. */
export function emailStatus(domainStatus: string | undefined, records: readonly EmailRecord[]): EmailStatus {
  const s = checkSummary(records);
  if (s.spf === "pass" && s.dkim === "pass" && (domainStatus === "verified" || domainStatus === "partially_verified")) return "verified";
  if (domainStatus === "verified") return "verified";
  if (domainStatus === "failed") return "error";
  if (domainStatus === "not_started" || !domainStatus) return "dns_required";
  return "verifying";
}

export function statusCopy(status: EmailStatus, domainStatus?: string): string {
  switch (status) {
    case "verified":
      return "Verified: your website can send email from this domain.";
    case "dns_required":
      return "Add the DNS records below, then Magic asks Resend to check them.";
    case "verifying":
      return domainStatus === "temporary_failure"
        ? "Resend can't see some records any more. It keeps checking for 72 hours; make sure they're still in place."
        : "Resend is checking the records. This usually takes a few minutes, and up to a few hours.";
    case "error":
      return "Resend couldn't find the records within 72 hours. Check them below, then press Check again.";
    default:
      return "Setting up.";
  }
}

const LOCAL_RE = /^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/;

/** A safe local part for the From address (letters, digits, . _ + -). */
export function normaliseLocalPart(raw: string | null | undefined): string | null {
  const s = (raw ?? "").trim().toLowerCase();
  if (!s || !LOCAL_RE.test(s) || s.includes("..")) return null;
  return s;
}

/** A display name with no characters that could break the From header. */
export function normaliseFromName(raw: string | null | undefined): string | null {
  const s = (raw ?? "").replace(/[\r\n"<>\\,;:@]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  return s || null;
}

export function fromHeader(name: string | null, address: string): string {
  return name ? `${name} <${address}>` : address;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function testEmail(args: { websiteName: string; domain: string; fromAddress: string }): { subject: string; html: string; text: string } {
  const site = args.websiteName.slice(0, 80);
  const subject = `Test email from ${site}`.slice(0, 120);
  const text = [
    `This is a test email from Magic Setup for ${site}.`,
    "",
    `It was sent from ${args.fromAddress} through Resend, which means your domain ${args.domain} is set up to send email.`,
    "",
    "If it landed in spam, mark it as not spam. New domains build a good reputation over the first few weeks.",
  ].join("\n");
  const html = `<!doctype html><html><body style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;line-height:1.5;color:#111">
<p>This is a test email from Magic Setup for <strong>${esc(site)}</strong>.</p>
<p>It was sent from <code>${esc(args.fromAddress)}</code> through Resend, which means your domain <strong>${esc(args.domain)}</strong> is set up to send email.</p>
<p style="color:#555">If it landed in spam, mark it as not spam. New domains build a good reputation over the first few weeks.</p>
</body></html>`;
  return { subject, html, text };
}

/** Plain-English reason Resend refused to register a domain, or null. */
export function createDomainError(kind: string, message: string): string | null {
  if (kind === "conflict") {
    return "Another Resend team already uses this domain. Sign in to Resend with the team that owns it and reconnect, or remove it from that team first.";
  }
  if (kind === "quota") {
    return "Your Resend plan's domain limit was reached (the free plan includes a small number of domains). Remove a domain you don't use in Resend, or upgrade, then try again.";
  }
  if (/invalid|not a valid/i.test(message)) return "Resend didn't accept that domain name.";
  return null;
}
