// Domains for Magic Setup (Stage 7a). Vercel-first.
//
//   connectDomain   add the customer's domain (and its www partner, redirecting
//                   to the main address with a 308) to the website's Vercel
//                   project, then check it.
//   checkDomains    ask Vercel what each address still needs (from
//                   /v6/domains/{d}/config: never hard-coded IPs), re-run the
//                   ownership check, and see whether HTTPS works. On Vercel DNS
//                   (workflow C) Magic adds a missing record itself, but only
//                   when no record already exists for that name: an existing
//                   record is reported, never replaced.
//   removeDomain    take an address off the Vercel project (DNS untouched).
//   availability    registrar availability + price (+ whether the TLD needs
//                   extra registration details Magic can't collect yet).
//   purchase        only ever runs from an APPROVED request. The order row is
//                   written before Vercel is asked, the POST is never retried,
//                   and an unclear outcome is reconciled, not repeated.
//
// Every query is scoped by account_id; magic_domains/magic_domain_orders are
// service-role written.

import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { vercelRequest, VercelApiError } from "../providers/vercel/api";
import {
  ContactSchema,
  buyErrorMessage,
  dnsInstructions,
  domainState,
  formatUsd,
  needsExtraContactInfo,
  orderState,
  parsePrice,
  relativeHost,
  type DomainInstruction,
  type DomainState,
  type VDomainConfig,
  type VProjectDomain,
} from "../providers/vercel/domains";
import { apexDomain, canonicalPair, isApex, isVercelProvidedHost, normalizeHostname, type DomainWorkflow } from "../domains";
import { detectDnsProvider, type DnsDetection } from "../dns/detect";
import { anyVercelToken, getProjectHosting, hostingTarget, vercelAccessToken, vercelToMagicError } from "./vercel";
import { requestApproval, type ApprovalRow } from "./approvals";
import { audit } from "./audit";
import { MagicError, getProject, type Actor } from "./projects";
import { safeErrorMessage } from "../redact";

const MAX_DOMAINS_PER_WEBSITE = 10;

export type DomainView = {
  hostname: string;
  isCanonical: boolean;
  redirectTo: string | null;
  state: DomainState | "removed";
  sslStatus: "pending" | "issued" | "error";
  instructions: DomainInstruction[];
  dnsProvider: string | null;
  workflow: DomainWorkflow;
  lastCheckedAt: string | null;
  lastError: string | null;
};

export type DomainOrderView = {
  id: string;
  domain: string;
  price: number;
  years: number;
  status: "submitting" | "pending" | "completed" | "failed" | "unknown";
  error: string | null;
  createdAt: string;
};

export type DomainsOverview = {
  domains: DomainView[];
  orders: DomainOrderView[];
  hostingReady: boolean;
  /** Every address connected and HTTPS working. */
  allLive: boolean;
};

type DomainRow = {
  id: string;
  hostname: string;
  is_apex: boolean;
  is_canonical: boolean;
  redirect_to: string | null;
  workflow: DomainWorkflow;
  dns_provider: string | null;
  nameservers: string[];
  verification_status: "pending" | "verified" | "misconfigured" | "error";
  ssl_status: "pending" | "issued" | "error";
  instructions: DomainInstruction[] | null;
  last_checked_at: string | null;
  last_error: string | null;
  vercel_project_id: string | null;
};

const ROW_COLUMNS = "id, hostname, is_apex, is_canonical, redirect_to, workflow, dns_provider, nameservers, verification_status, ssl_status, instructions, last_checked_at, last_error, vercel_project_id";
const ORDER_COLUMNS = "id, domain, price, years, status, error, created_at, provider_order_id, connection_id, project_id";

function assertWrite(actor: Actor) {
  if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not change websites.");
}

function stateOf(r: DomainRow): DomainView["state"] {
  if (r.verification_status === "verified") return "connected";
  if (r.verification_status === "error") return "removed";
  const ins = r.instructions ?? [];
  return ins.some((i) => i.type === "TXT") ? "needs_verification" : "needs_records";
}

function toView(r: DomainRow): DomainView {
  return {
    hostname: r.hostname,
    isCanonical: r.is_canonical,
    redirectTo: r.redirect_to,
    state: stateOf(r),
    sslStatus: r.ssl_status,
    instructions: Array.isArray(r.instructions) ? r.instructions : [],
    dnsProvider: r.dns_provider,
    workflow: r.workflow,
    lastCheckedAt: r.last_checked_at,
    lastError: r.last_error,
  };
}

async function loadRows(actor: Actor, projectId: string): Promise<DomainRow[]> {
  const { data } = await createAdminClient().from("magic_domains").select(ROW_COLUMNS).eq("account_id", actor.accountId).eq("project_id", projectId).order("is_canonical", { ascending: false }).order("hostname");
  return (data ?? []) as DomainRow[];
}

async function loadOrders(actor: Actor, projectId: string): Promise<(DomainOrderView & { provider_order_id: string | null; connection_id: string | null })[]> {
  const { data } = await createAdminClient().from("magic_domain_orders").select(ORDER_COLUMNS).eq("account_id", actor.accountId).eq("project_id", projectId).order("created_at", { ascending: false }).limit(10);
  return ((data ?? []) as { id: string; domain: string; price: number | string; years: number; status: DomainOrderView["status"]; error: string | null; created_at: string; provider_order_id: string | null; connection_id: string | null }[]).map((o) => ({
    id: o.id,
    domain: o.domain,
    price: Number(o.price),
    years: o.years,
    status: o.status,
    error: o.error,
    createdAt: o.created_at,
    provider_order_id: o.provider_order_id,
    connection_id: o.connection_id,
  }));
}

function overview(rows: DomainRow[], orders: DomainOrderView[], hostingReady: boolean): DomainsOverview {
  const domains = rows.map(toView);
  return {
    domains,
    orders: orders.map(({ id, domain, price, years, status, error, createdAt }) => ({ id, domain, price, years, status, error, createdAt })),
    hostingReady,
    allLive: domains.length > 0 && domains.every((d) => d.state === "connected" && d.sslStatus === "issued"),
  };
}

/** What Magic knows (no calls to Vercel). */
export async function getProjectDomains(actor: Actor, projectId: string): Promise<DomainsOverview> {
  await getProject(actor, projectId);
  const [rows, orders, hosting] = await Promise.all([loadRows(actor, projectId), loadOrders(actor, projectId), getProjectHosting(actor, projectId)]);
  return overview(rows, orders, hosting?.status === "active");
}

// ── Vercel calls ────────────────────────────────────────────────────────────

type Target = NonNullable<Awaited<ReturnType<typeof hostingTarget>>>;

const projPath = (t: Target, host?: string) => `/v9/projects/${encodeURIComponent(t.vercelProjectId)}/domains${host ? `/${encodeURIComponent(host)}` : ""}`;

async function addToProject(t: Target, host: string, redirect: string | null): Promise<VProjectDomain> {
  try {
    const { data } = await vercelRequest<VProjectDomain>(t.token, "POST", `/v10/projects/${encodeURIComponent(t.vercelProjectId)}/domains`, {
      teamId: t.teamId,
      body: redirect ? { name: host, redirect, redirectStatusCode: 308 } : { name: host },
    });
    return data;
  } catch (e) {
    if (e instanceof VercelApiError && (e.status === 409 || e.status === 400)) {
      // Already on THIS project (a retry, or added by hand)? Adopt it.
      const existing = await vercelRequest<VProjectDomain>(t.token, "GET", projPath(t, host), { teamId: t.teamId, allow: [404] }).catch(() => null);
      if (existing && existing.status === 200 && existing.data?.name) {
        const want = redirect ?? null;
        if ((existing.data.redirect ?? null) !== want) {
          const { data } = await vercelRequest<VProjectDomain>(t.token, "PATCH", projPath(t, host), {
            teamId: t.teamId,
            body: want ? { redirect: want, redirectStatusCode: 308 } : { redirect: null, redirectStatusCode: null },
          });
          return data;
        }
        return existing.data;
      }
      if (e.status === 409) {
        throw new MagicError(
          "validation",
          `${host} is already connected to another Vercel project. Remove it there first (Vercel → that project → Settings → Domains), then try again.`
        );
      }
      if (/deployment/i.test(e.message)) {
        throw new MagicError("validation", "Vercel won't add a domain until the website's latest deployment has succeeded. Fix the deployment first, then try again.");
      }
      throw new MagicError("validation", `Vercel didn't accept ${host}: ${e.message.replace(/^Vercel:\s*/, "")}`);
    }
    if (e instanceof VercelApiError && e.status === 403) {
      throw new MagicError("validation", `Vercel says this account can't use ${host}. If it's registered on another Vercel account, remove it there first.`);
    }
    vercelToMagicError(e, `Couldn't add ${host} on Vercel.`);
  }
}

async function readState(t: Target, host: string): Promise<{ pd: VProjectDomain | null; cfg: VDomainConfig | null }> {
  const got = await vercelRequest<VProjectDomain>(t.token, "GET", projPath(t, host), { teamId: t.teamId, allow: [404] });
  if (got.status === 404) return { pd: null, cfg: null };
  let pd = got.data;
  if (!pd.verified) {
    const v = await vercelRequest<VProjectDomain>(t.token, "POST", `${projPath(t, host)}/verify`, { teamId: t.teamId, allow: [400] }).catch(() => null);
    if (v && v.status === 200 && v.data?.verified) pd = { ...pd, verified: true };
  }
  const cfg = await vercelRequest<VDomainConfig>(t.token, "GET", `/v6/domains/${encodeURIComponent(host)}/config?projectIdOrName=${encodeURIComponent(t.vercelProjectId)}`, { teamId: t.teamId });
  return { pd, cfg: cfg.data };
}

type VRecord = { id: string; name: string; type: string; value: string };

/**
 * Workflow C: the domain's DNS is on Vercel. Add the missing A/CNAME record,
 * but only when the name has no address record already. Returns a problem to
 * show the person, or null.
 */
async function addVercelDnsRecords(t: Target, apex: string, needed: DomainInstruction[]): Promise<string | null> {
  const want = needed.filter((n) => n.type === "A" || n.type === "CNAME");
  if (!want.length) return null;
  let records: VRecord[] = [];
  try {
    const { data } = await vercelRequest<{ records?: VRecord[] }>(t.token, "GET", `/v5/domains/${encodeURIComponent(apex)}/records?limit=100`, { teamId: t.teamId });
    records = data.records ?? [];
  } catch (e) {
    return `Couldn't read the domain's records on Vercel: ${safeErrorMessage(e)}`.slice(0, 300);
  }
  const problems: string[] = [];
  for (const n of want) {
    const name = n.host === "@" ? "" : n.host;
    const clash = records.find((r) => r.name === name && ["A", "AAAA", "ALIAS", "CNAME"].includes(r.type.toUpperCase()));
    if (clash) {
      if (clash.type.toUpperCase() === n.type && clash.value.replace(/\.$/, "").toLowerCase() === n.value.toLowerCase()) continue;
      problems.push(
        `${n.fqdn} already has a ${clash.type} record pointing to ${clash.value}. Magic won't replace an existing record: if it's no longer needed, delete it in Vercel → Domains → ${apex}, and Magic will add the right one.`
      );
      continue;
    }
    try {
      await vercelRequest(t.token, "POST", `/v2/domains/${encodeURIComponent(apex)}/records`, {
        teamId: t.teamId,
        body: { name, type: n.type, value: n.value, ttl: 60, comment: "Added by Magic Setup" },
      });
    } catch (e) {
      problems.push(`Couldn't add the ${n.type} record for ${n.fqdn}: ${safeErrorMessage(e)}`.slice(0, 300));
    }
  }
  return problems.length ? problems.join(" ").slice(0, 500) : null;
}

/** HTTPS works (any HTTP answer after a TLS handshake). Only called for addresses Vercel says point at it. */
export async function httpsWorks(host: string): Promise<boolean> {
  const h = normalizeHostname(host);
  if (!h || h !== host) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6_000);
  try {
    await fetch(`https://${h}/`, { method: "HEAD", redirect: "manual", signal: ctrl.signal, cache: "no-store", headers: { "User-Agent": "Magic-Setup-Verify" } });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// ── Connect / check / remove ────────────────────────────────────────────────

async function requireTarget(actor: Actor, projectId: string): Promise<Target> {
  const t = await hostingTarget(actor, projectId);
  if (!t) throw new MagicError("validation", "Put the website on Vercel first (Infrastructure → Hosting). Then you can connect a domain.");
  return t;
}

/** Connect the customer's domain (and its www partner) to the website. Safe to repeat. */
export async function connectDomain(actor: Actor, projectId: string, input: string, opts: { prefer?: "apex" | "www" } = {}): Promise<DomainsOverview> {
  assertWrite(actor);
  const project = await getProject(actor, projectId);
  const host = normalizeHostname(input);
  if (!host) throw new MagicError("validation", "That doesn't look like a domain name, e.g. mybakery.com");
  if (isVercelProvidedHost(host)) throw new MagicError("validation", "Addresses ending in .vercel.app come with your website already. Enter your own domain.");
  const t = await requireTarget(actor, projectId);

  const pair = canonicalPair(host, opts.prefer ?? "apex");
  const existing = await loadRows(actor, projectId);
  const adding = [pair.canonical, pair.redirectFrom].filter((h): h is string => !!h && !existing.some((r) => r.hostname === h));
  if (existing.length + adding.length > MAX_DOMAINS_PER_WEBSITE) throw new MagicError("limit_reached", `A website can have up to ${MAX_DOMAINS_PER_WEBSITE} addresses in Magic Setup.`);

  let detection: DnsDetection | null = null;
  try {
    detection = await detectDnsProvider(pair.canonical);
  } catch {
    detection = null;
  }
  const workflow: DomainWorkflow = detection?.usesVercel ? "vercel_dns" : "external_dns";

  await addToProject(t, pair.canonical, null);
  if (pair.redirectFrom) await addToProject(t, pair.redirectFrom, pair.canonical);

  const admin = createAdminClient();
  const base = {
    account_id: actor.accountId,
    project_id: projectId,
    workflow,
    dns_provider: detection?.provider?.label ?? (detection?.usesVercel ? "Vercel" : null),
    nameservers: detection?.nameservers ?? [],
    connection_id: t.connectionId,
    vercel_project_id: t.vercelProjectId,
  };
  const { error } = await admin.from("magic_domains").upsert(
    [
      { ...base, hostname: pair.canonical, is_apex: isApex(pair.canonical), is_canonical: true, redirect_to: null, redirect_status_code: null },
      ...(pair.redirectFrom ? [{ ...base, hostname: pair.redirectFrom, is_apex: isApex(pair.redirectFrom), is_canonical: false, redirect_to: pair.canonical, redirect_status_code: 308 }] : []),
    ],
    { onConflict: "project_id,hostname" }
  );
  if (error) throw new MagicError("internal", "Couldn't record the domain.");
  // Only one main address per website.
  await admin.from("magic_domains").update({ is_canonical: false }).eq("account_id", actor.accountId).eq("project_id", projectId).neq("hostname", pair.canonical);
  await admin.from("magic_projects").update({ primary_domain: pair.canonical, domain_workflow: workflow }).eq("id", projectId).eq("account_id", actor.accountId);
  await audit({
    accountId: actor.accountId,
    projectId,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "domain.connected",
    summary: `Added ${pair.canonical}${pair.redirectFrom ? ` (and ${pair.redirectFrom}, redirecting to it)` : ""} to ${project.name} on Vercel`,
  });
  return checkDomains(actor, projectId);
}

/** Ask Vercel where each address stands and record exactly what's still needed. */
export async function checkDomains(actor: Actor, projectId: string): Promise<DomainsOverview> {
  const project = await getProject(actor, projectId);
  await refreshOrders(actor, projectId).catch((e) => console.error("magic domain orders refresh failed:", safeErrorMessage(e)));
  const rows = await loadRows(actor, projectId);
  const t = rows.length ? await hostingTarget(actor, projectId) : null;
  if (!t || !rows.length) return overview(rows, await loadOrders(actor, projectId), !!t);

  const admin = createAdminClient();
  const now = new Date().toISOString();
  for (const r of rows) {
    const apex = apexDomain(r.hostname);
    try {
      let { pd, cfg } = await readState(t, r.hostname);
      if (!pd) {
        await admin.from("magic_domains").update({ verification_status: "error", ssl_status: "pending", instructions: [], last_checked_at: now, last_error: "This address isn't on the website's Vercel project any more. Connect it again to use it." }).eq("id", r.id).eq("account_id", actor.accountId);
        continue;
      }
      let instructions = dnsInstructions(r.hostname, apex, pd, cfg);
      let problem: string | null = null;
      if (r.workflow === "vercel_dns" && domainState(pd, cfg) === "needs_records") {
        problem = await addVercelDnsRecords(t, apex, instructions);
        if (!problem) {
          ({ pd, cfg } = await readState(t, r.hostname));
          instructions = dnsInstructions(r.hostname, apex, pd, cfg);
        }
      }
      const state = domainState(pd, cfg);
      const ssl = state === "connected" ? ((await httpsWorks(r.hostname)) ? "issued" : "pending") : "pending";
      await admin
        .from("magic_domains")
        .update({ verification_status: state === "connected" ? "verified" : "misconfigured", ssl_status: ssl, instructions, last_checked_at: now, last_error: problem })
        .eq("id", r.id)
        .eq("account_id", actor.accountId);
    } catch (e) {
      const msg = e instanceof MagicError ? e.message : safeErrorMessage(e);
      await admin.from("magic_domains").update({ last_checked_at: now, last_error: `Couldn't check with Vercel: ${msg}`.slice(0, 500) }).eq("id", r.id).eq("account_id", actor.accountId);
    }
  }

  const fresh = await loadRows(actor, projectId);
  const canonical = fresh.find((r) => r.is_canonical);
  if (canonical && canonical.verification_status === "verified" && canonical.ssl_status === "issued") {
    const liveUrl = `https://${canonical.hostname}`;
    if (project.live_url !== liveUrl) {
      await admin.from("magic_projects").update({ live_url: liveUrl }).eq("id", projectId).eq("account_id", actor.accountId);
      await audit({ accountId: actor.accountId, projectId, actorType: "system", action: "domain.live", summary: `${project.name} is live at ${liveUrl}` });
    }
  }
  return overview(fresh, await loadOrders(actor, projectId), true);
}

/** Take an address (and anything redirecting to it) off the website. DNS records are left as they are. */
export async function removeDomain(actor: Actor, projectId: string, input: string): Promise<DomainsOverview> {
  assertWrite(actor);
  const project = await getProject(actor, projectId);
  const host = normalizeHostname(input);
  const rows = await loadRows(actor, projectId);
  const row = rows.find((r) => r.hostname === host);
  if (!host || !row) throw new MagicError("not_found", "That address isn't connected to this website.");
  const targets = [row, ...rows.filter((r) => r.redirect_to === row.hostname)];
  const t = await hostingTarget(actor, projectId);
  if (t) {
    for (const r of targets) {
      try {
        await vercelRequest(t.token, "DELETE", projPath(t, r.hostname), { teamId: t.teamId, allow: [404] });
      } catch (e) {
        vercelToMagicError(e, `Couldn't remove ${r.hostname} on Vercel.`);
      }
    }
  }
  const admin = createAdminClient();
  await admin.from("magic_domains").delete().eq("account_id", actor.accountId).eq("project_id", projectId).in("id", targets.map((r) => r.id));
  if (row.is_canonical) {
    const hosting = await getProjectHosting(actor, projectId).catch(() => null);
    const vercelUrl = hosting?.liveUrl && /^https:\/\/[a-z0-9-]+\.vercel\.app$/.test(hosting.liveUrl) ? hosting.liveUrl : null;
    await admin
      .from("magic_projects")
      .update({ primary_domain: null, domain_workflow: "vercel_url", ...(project.live_url === `https://${row.hostname}` ? { live_url: vercelUrl } : {}) })
      .eq("id", projectId)
      .eq("account_id", actor.accountId);
  }
  await audit({
    accountId: actor.accountId,
    projectId,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "domain.removed",
    summary: `Removed ${targets.map((r) => r.hostname).join(" and ")} from ${project.name} (DNS records left unchanged)`,
  });
  return getProjectDomains(actor, projectId);
}

// ── Registrar: availability, price, purchase ────────────────────────────────

export type Availability = {
  domain: string;
  available: boolean;
  price: number | null;
  renewalPrice: number | null;
  years: number;
  /** Magic can register it (price known, no extra registry details needed). */
  canBuyHere: boolean;
  note: string | null;
};

export async function checkDomainAvailability(actor: Actor, input: string): Promise<Availability> {
  const host = normalizeHostname(input);
  if (!host) throw new MagicError("validation", "That doesn't look like a domain name, e.g. mybakery.com");
  if (isVercelProvidedHost(host)) throw new MagicError("validation", "Enter the domain you'd like to buy, e.g. mybakery.com");
  if (!isApex(host)) throw new MagicError("validation", `Domains are bought as a whole, e.g. ${apexDomain(host)}.`);
  const v = await anyVercelToken(actor.accountId);
  if (!v) throw new MagicError("validation", "Connect Vercel first (Connections page). Domains are bought on your own Vercel account.");
  const enc = encodeURIComponent(host);
  try {
    const a = await vercelRequest<{ available?: boolean }>(v.token, "GET", `/v1/registrar/domains/${enc}/availability`, { teamId: v.teamId });
    if (!a.data?.available) return { domain: host, available: false, price: null, renewalPrice: null, years: 1, canBuyHere: false, note: `${host} is already registered.` };
    const [p, schema] = await Promise.all([
      vercelRequest(v.token, "GET", `/v1/registrar/domains/${enc}/price?years=1`, { teamId: v.teamId }),
      vercelRequest(v.token, "GET", `/v1/registrar/domains/${enc}/contact-info/schema`, { teamId: v.teamId }).catch(() => null),
    ]);
    const price = parsePrice(p.data);
    const extra = schema ? needsExtraContactInfo(schema.data) : true;
    const canBuyHere = price.purchase !== null && !extra;
    const note = price.purchase === null
      ? "Vercel didn't give a fixed price for this domain, so Magic can't buy it. You can buy it on vercel.com/domains."
      : extra
        ? "This kind of domain needs extra registration details Magic can't collect yet. You can buy it on vercel.com/domains, then connect it here."
        : null;
    return { domain: host, available: true, price: price.purchase, renewalPrice: price.renewal, years: price.years, canBuyHere, note };
  } catch (e) {
    if (e instanceof VercelApiError) {
      const msg = buyErrorMessage(e.code, e.status);
      if (msg && e.code !== "forbidden") return { domain: host, available: false, price: null, renewalPrice: null, years: 1, canBuyHere: false, note: msg.replace(/ Nothing was bought\.?/, "") };
    }
    vercelToMagicError(e, "Couldn't check that domain with Vercel.");
  }
}

/**
 * Ask to buy a domain. Creates an approval request showing the exact name,
 * price and registration details; nothing is bought or charged until a person
 * with edit rights approves it.
 */
export async function requestDomainPurchase(
  actor: Actor,
  projectId: string,
  input: { domain: string; autoRenew?: boolean; contact: unknown }
): Promise<{ approval: ApprovalRow; reused: boolean }> {
  assertWrite(actor);
  const project = await getProject(actor, projectId);
  const parsed = ContactSchema.safeParse(input.contact);
  if (!parsed.success) throw new MagicError("validation", parsed.error.issues[0]?.message ?? "Check the registration details.");
  const avail = await checkDomainAvailability(actor, input.domain);
  if (!avail.available) throw new MagicError("validation", avail.note ?? `${avail.domain} isn't available.`);
  if (!avail.canBuyHere || avail.price === null) throw new MagicError("validation", avail.note ?? "Magic can't buy this domain.");
  const v = await anyVercelToken(actor.accountId);
  if (!v) throw new MagicError("validation", "Connect Vercel first.");
  const autoRenew = input.autoRenew !== false;
  return requestApproval(actor, {
    projectId,
    action: "vercel.buy_domain",
    risk: "high",
    summary: `Buy ${avail.domain} for ${formatUsd(avail.price)} (1 year) on your Vercel account`,
    plan: {
      domain: avail.domain,
      years: 1,
      expected_price: avail.price,
      renewal_price: avail.renewalPrice,
      currency: "USD",
      auto_renew: autoRenew,
      connection_id: v.connectionId,
      contact: parsed.data,
      website: project.name,
      steps: [
        `Register ${avail.domain} for 1 year through Vercel, charged ${formatUsd(avail.price)} to the payment method on your Vercel account.`,
        autoRenew
          ? `It renews automatically each year${avail.renewalPrice ? ` (currently ${formatUsd(avail.renewalPrice)}/year)` : ""}. You can turn this off in Vercel → Domains.`
          : "It won't renew automatically: you'll need to renew it in Vercel before it expires.",
        `Then connect it to ${project.name}, with www.${avail.domain} redirecting to it.`,
      ],
    },
  });
}

type BuyPlan = { domain: string; years: number; expected_price: number; auto_renew: boolean; connection_id: string; contact: unknown };

/** Carry out an approved purchase (called from approveAndRun only). */
export async function runApprovedPurchase(actor: Actor, approval: ApprovalRow): Promise<{ domain: string; status: DomainOrderView["status"] }> {
  const plan = approval.plan as unknown as BuyPlan;
  const domain = normalizeHostname(plan.domain);
  const contact = ContactSchema.safeParse(plan.contact);
  if (!domain || !contact.success || !(plan.expected_price > 0) || !approval.project_id) throw new MagicError("validation", "This request is incomplete. Ask again.");
  const projectId = approval.project_id;
  const admin = createAdminClient();
  try {
    const { token, teamId } = await vercelAccessToken(actor.accountId, plan.connection_id);
    const { data: order, error } = await admin
      .from("magic_domain_orders")
      .insert({ account_id: actor.accountId, project_id: projectId, approval_id: approval.id, connection_id: plan.connection_id, domain, years: plan.years || 1, price: plan.expected_price, auto_renew: plan.auto_renew !== false, status: "submitting" })
      .select("id")
      .single();
    if (error || !order) throw new MagicError("validation", "A purchase of this domain is already in progress. Check the Domains page.");

    let orderId: string | null = null;
    try {
      const { data } = await vercelRequest<{ orderId?: string }>(token, "POST", `/v1/registrar/domains/${encodeURIComponent(domain)}/buy`, {
        teamId,
        retries: 0,
        timeoutMs: 30_000,
        body: { autoRenew: plan.auto_renew !== false, years: plan.years || 1, expectedPrice: plan.expected_price, contactInformation: contact.data },
      });
      orderId = typeof data?.orderId === "string" ? data.orderId : null;
    } catch (e) {
      const definite = e instanceof VercelApiError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
      if (definite) {
        const msg = buyErrorMessage((e as VercelApiError).code, (e as VercelApiError).status) ?? `Vercel refused the purchase: ${(e as VercelApiError).message.replace(/^Vercel:\s*/, "")}. Nothing was bought.`;
        await admin.from("magic_domain_orders").update({ status: "failed", error: msg.slice(0, 500) }).eq("id", order.id);
        throw new MagicError("validation", msg);
      }
      await admin.from("magic_domain_orders").update({ status: "unknown", error: "Vercel didn't confirm the order. Magic will check whether it went through." }).eq("id", order.id);
      throw new MagicError("internal", "Vercel didn't confirm whether the purchase went through. Don't buy it again: Magic will check automatically on the Domains page.");
    }

    await admin.from("magic_domain_orders").update({ status: orderId ? "pending" : "unknown", provider_order_id: orderId }).eq("id", order.id);
    await audit({
      accountId: actor.accountId,
      projectId,
      actorType: "user",
      actorUserId: actor.userId,
      action: "domain.purchase_submitted",
      summary: `Bought ${domain} for ${formatUsd(plan.expected_price)} through Vercel (order ${orderId ?? "pending confirmation"})`,
      details: { approval_id: approval.id },
    });
    await refreshOrders(actor, projectId).catch(() => undefined);
    const { data: latest } = await admin.from("magic_domain_orders").select("status").eq("id", order.id).maybeSingle<{ status: DomainOrderView["status"] }>();
    return { domain, status: latest?.status ?? "pending" };
  } finally {
    await scrubContact(actor, approval);
  }
}

/** Registration details are only needed until the order is sent: keep name + country for the record, drop the rest. */
async function scrubContact(actor: Actor, approval: ApprovalRow) {
  const plan = approval.plan as Record<string, unknown>;
  const c = (plan.contact ?? {}) as Record<string, unknown>;
  const kept = { firstName: c.firstName ?? null, lastName: c.lastName ?? null, country: c.country ?? null, removed: true };
  await createAdminClient().from("magic_approvals").update({ plan: { ...plan, contact: kept } }).eq("id", approval.id).eq("account_id", actor.accountId);
}

/** Follow up open orders; when one completes, connect the domain to the website. */
export async function refreshOrders(actor: Actor, projectId: string): Promise<void> {
  const orders = (await loadOrders(actor, projectId)).filter((o) => o.status === "pending" || o.status === "unknown" || o.status === "submitting");
  if (!orders.length) return;
  const admin = createAdminClient();
  for (const o of orders) {
    if (!o.connection_id) continue;
    const { token, teamId } = await vercelAccessToken(actor.accountId, o.connection_id);
    let state: "pending" | "completed" | "failed" = "pending";
    let error: string | null = null;
    if (o.provider_order_id) {
      const r = await vercelRequest(token, "GET", `/v1/registrar/orders/${encodeURIComponent(o.provider_order_id)}`, { teamId, allow: [404] });
      if (r.status !== 404) ({ state, error } = orderState(r.data, o.domain));
    } else if (Date.now() - new Date(o.createdAt).getTime() > 60_000) {
      // No order id (unclear response): does the domain now exist on the account?
      const d = await vercelRequest<{ domain?: { boughtAt?: number | null } }>(token, "GET", `/v5/domains/${encodeURIComponent(o.domain)}`, { teamId, allow: [404] });
      if (d.status === 200 && d.data?.domain?.boughtAt) state = "completed";
    }
    if (state === "pending") continue;
    await admin.from("magic_domain_orders").update({ status: state, error }).eq("id", o.id).eq("account_id", actor.accountId);
    await audit({
      accountId: actor.accountId,
      projectId,
      actorType: "system",
      action: state === "completed" ? "domain.purchased" : "domain.purchase_failed",
      outcome: state === "completed" ? "success" : "failure",
      summary: state === "completed" ? `${o.domain} is registered on your Vercel account` : `Buying ${o.domain} didn't complete: ${error ?? "unknown reason"}`,
    });
    if (state === "completed" && actor.canWrite) {
      const rows = await loadRows(actor, projectId);
      if (!rows.some((r) => apexDomain(r.hostname) === o.domain)) {
        await connectDomain(actor, projectId, o.domain).catch((e) => console.error("magic connect after purchase failed:", safeErrorMessage(e)));
      }
    }
  }
}

/** Plain-language summary for the workflow step, MCP and the dashboard. */
export function describeDomains(ov: DomainsOverview): string {
  if (!ov.domains.length) return "No domain connected; the website uses its free .vercel.app address.";
  return ov.domains
    .map((d) => {
      const role = d.isCanonical ? "main address" : d.redirectTo ? `redirects to ${d.redirectTo}` : "extra address";
      const st =
        d.state === "connected"
          ? d.sslStatus === "issued"
            ? "connected, HTTPS working"
            : "connected, waiting for the HTTPS certificate"
          : d.state === "removed"
            ? "no longer on the Vercel project"
            : `needs ${d.instructions.length} DNS record${d.instructions.length === 1 ? "" : "s"}: ${d.instructions.map((i) => `${i.type} ${i.host} → ${i.value}`).join("; ")}`;
      return `${d.hostname} (${role}): ${st}`;
    })
    .join("\n");
}

export { relativeHost };
