// DNS provider boundary. Vercel DNS is the only automated provider today
// (workflow C). Any other DNS host goes through the "manual" adapter, which
// produces exact instructions for the customer to follow, and Magic verifies
// the result with public DNS lookups (workflow B).
//
// To add a provider later (e.g. Cloudflare), implement DnsProviderAdapter and
// register it. No other code needs to change: the domain workflow only talks
// to this interface. Cloudflare is intentionally NOT implemented now.

import type { DnsRecord } from "../domains";

export type DnsChange =
  | { op: "create"; record: DnsRecord }
  | { op: "update"; from: DnsRecord; to: DnsRecord }
  | { op: "delete"; record: DnsRecord };

export type DnsChangePlan = {
  domain: string;
  changes: DnsChange[];
  /** Existing records the plan would replace or that conflict (requires approval). */
  conflicts: { existing: DnsRecord; reason: string }[];
  /** Records deliberately left untouched (email, verification, unrelated). */
  preserved: DnsRecord[];
  disruptive: boolean;
};

export interface DnsProviderAdapter {
  /** "vercel" | "manual" | future: "cloudflare", "route53", … */
  readonly id: string;
  readonly automated: boolean;
  listRecords(domain: string): Promise<DnsRecord[]>;
  /** Compute a plan. Pure apart from reading current records; changes nothing. */
  planChanges(domain: string, desired: DnsRecord[]): Promise<DnsChangePlan>;
  /** Apply an APPROVED plan. Manual adapters throw: the customer applies it. */
  applyPlan(plan: DnsChangePlan, approvalId: string): Promise<void>;
}
