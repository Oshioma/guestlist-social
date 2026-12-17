// Email service for Magic Setup (Stage 7b): transactional email through the
// customer's own Resend account.
//
// What it does, in order, each step idempotent and recorded so a retry only
// redoes what failed:
//   1. register the sending domain at Resend (or adopt it if this team has it)
//   2. show the exact DNS records Resend asks for; when the domain's DNS is on
//      Vercel, add them there (additive only: never replaces a record)
//   3. ask Resend to verify SPF + DKIM; recommend DMARC (added on Vercel DNS
//      only when the domain has none)
//   4. once verified: create a sending-only API key limited to that domain,
//      save it as the website's RESEND_API_KEY on Vercel (secret), point the
//      database's sign-in emails at Resend SMTP, and send a test email
//
// Never: replaces an existing DNS record, overwrites a RESEND_API_KEY that
// Magic didn't set, replaces an SMTP server someone else configured, or
// deletes anything at Resend. Nothing here costs money (Resend's free plan
// covers it), so no approval is needed; the limits are explained instead.
//
// Tenant scoping: every service-role read/write is filtered by account_id
// (and project_id), and the project is loaded through getProject first.

import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { resendOAuthConfig, type ResendOAuthConfig } from "../providers/resend/config";
import { refreshResendToken, revokeResendGrant, isDeadGrant, ResendOAuthError, resendTeamHint, type ResendTokenSet } from "../providers/resend/oauth";
import { resendRequest, ResendApiError } from "../providers/resend/api";
import {
  checkSummary,
  createDomainError,
  dmarcRecord,
  emailRecords,
  emailStatus,
  fromHeader,
  isDmarc,
  normaliseFromName,
  normaliseLocalPart,
  statusCopy,
  testEmail,
  RESEND_REGIONS,
  type EmailRecord,
  type EmailStatus,
  type ResendDomain,
  type ResendRegion,
} from "../providers/resend/email";
import { ProviderError } from "../providers/types";
import { vercelRequest } from "../providers/vercel/api";
import { apexDomain, isVercelProvidedHost, normalizeHostname } from "../domains";
import { detectDnsProvider, resolveDmarc } from "../dns/detect";
import { safeErrorMessage } from "../redact";
import { putCredential, getCredential, deleteCredentials } from "./credentials";
import { audit } from "./audit";
import { MagicError, getProject, type Actor, type ProjectRow } from "./projects";
import { deployLatest, envSetByOthers, hostingTarget, setProjectEnv } from "./vercel";
import { configureAuthSmtp } from "./supabase";

// ── Types ───────────────────────────────────────────────────────────────────

export type ResendConnection = {
  id: string;
  account_id: string;
  status: string;
  external_account_id: string | null;
  external_account_name: string | null;
  metadata: { client_id?: string; client_kind?: string } | null;
  last_error: string | null;
};

type StepName = "dns" | "api_key" | "vercel_env" | "supabase_smtp" | "test_email";
type StepState = { status: "done" | "skipped" | "error"; at: string; message?: string };

type EmailRow = {
  id: string;
  account_id: string;
  project_id: string;
  connection_id: string | null;
  sending_domain: string;
  from_address: string | null;
  from_name: string | null;
  external_domain_id: string | null;
  region: string | null;
  status: EmailStatus;
  domain_status: string | null;
  spf_status: string;
  dkim_status: string;
  dmarc_status: string;
  supabase_smtp: boolean;
  records: EmailRecord[];
  steps: Partial<Record<StepName, StepState>> & { verify_requested_at?: string };
  api_key_id: string | null;
  last_error: string | null;
  last_checked_at: string | null;
  last_test_sent_at: string | null;
  lease_until: string | null;
};

export type EmailView = {
  available: boolean;
  connected: boolean;
  connectionName: string | null;
  connectionProblem: string | null;
  configured: boolean;
  suggestedDomain: string | null;
  domain: string | null;
  fromAddress: string | null;
  fromName: string | null;
  region: string | null;
  status: EmailStatus | null;
  statusText: string | null;
  spf: string;
  dkim: string;
  dmarc: string;
  records: EmailRecord[];
  steps: Partial<Record<StepName, StepState>>;
  lastError: string | null;
  lastCheckedAt: string | null;
  lastTestSentAt: string | null;
  /** Everything Magic does for email is finished (verified + key + setting + test). */
  complete: boolean;
};

const ROW_COLUMNS =
  "id, account_id, project_id, connection_id, sending_domain, from_address, from_name, external_domain_id, region, status, domain_status, spf_status, dkim_status, dmarc_status, supabase_smtp, records, steps, api_key_id, last_error, last_checked_at, last_test_sent_at, lease_until";
const CONN_COLUMNS = "id, account_id, status, external_account_id, external_account_name, metadata, last_error";
const DOMAIN_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const at = () => new Date().toISOString();

function assertWrite(actor: Actor) {
  if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not change websites.");
}

export function resendAvailable(): boolean {
  return process.env.MAGIC_RESEND_DISABLED !== "1";
}

function toMagicError(e: unknown, fallback: string): never {
  if (e instanceof MagicError) throw e;
  if (e instanceof ProviderError) {
    const msg: Record<string, string> = {
      unauthorised: "Resend access has expired. Reconnect Resend on the Connections page.",
      forbidden: "Magic Setup doesn't have permission for that in your Resend team. Reconnect Resend and allow full access.",
      not_found: "Resend couldn't find that. It may have been deleted in Resend.",
      rate_limited: "Resend is asking Magic to slow down. Try again in a minute.",
      unavailable: "Resend isn't responding right now. Try again shortly.",
    };
    throw new MagicError(e.kind === "quota" ? "limit_reached" : e.kind === "validation" || e.kind === "conflict" ? "validation" : "internal", msg[e.kind] ?? `${fallback} ${e.message}`.slice(0, 300));
  }
  throw new MagicError("internal", fallback);
}

// ── Connection + tokens ─────────────────────────────────────────────────────

export async function listResendConnections(accountId: string): Promise<ResendConnection[]> {
  const { data } = await createAdminClient()
    .from("magic_provider_connections")
    .select(CONN_COLUMNS)
    .eq("account_id", accountId)
    .eq("provider", "resend")
    .in("status", ["connected", "expired", "error"])
    .order("connected_at", { ascending: false, nullsFirst: false });
  return (data ?? []) as ResendConnection[];
}

async function getResendConnection(accountId: string, connectionId?: string | null): Promise<ResendConnection | null> {
  const all = await listResendConnections(accountId);
  if (connectionId) return all.find((c) => c.id === connectionId) ?? null;
  return all.find((c) => c.status === "connected") ?? all[0] ?? null;
}

/** The client a connection was authorised with (the metadata-document URL depends on the origin, so it is stored). */
function clientFor(conn: ResendConnection): ResendOAuthConfig | null {
  const id = conn.metadata?.client_id;
  if (!id) return null;
  const envId = process.env.MAGIC_RESEND_OAUTH_CLIENT_ID?.trim();
  if (envId && envId === id) return { clientId: id, clientSecret: process.env.MAGIC_RESEND_OAUTH_CLIENT_SECRET?.trim() || null, kind: "registered" };
  return { clientId: id, clientSecret: null, kind: conn.metadata?.client_kind === "registered" ? "registered" : "metadata_document" };
}

/** Store a rotated token set: the refresh token FIRST (the old one is already spent). */
async function storeTokens(accountId: string, connectionId: string, t: ResendTokenSet) {
  if (t.refreshToken) await putCredential(accountId, connectionId, "refresh_token", t.refreshToken, null);
  await putCredential(accountId, connectionId, "access_token", t.accessToken, t.accessExpiresAt);
}

/** After the OAuth callback. One Resend connection per workspace: reconnecting replaces it. */
export async function saveResendAuthorisation(input: { accountId: string; userId: string; tokens: ResendTokenSet; client: ResendOAuthConfig }): Promise<{ connectionId: string }> {
  if (!input.tokens.refreshToken) throw new MagicError("validation", "Resend didn't give Magic a way to stay connected. Please connect again.");
  if (input.tokens.scopes.length && !input.tokens.scopes.includes("full_access")) {
    throw new MagicError("validation", "Magic needs full access to your Resend team to add domains and create a sending key. Connect again and allow it.");
  }
  const admin = createAdminClient();
  const now = at();
  const hint = resendTeamHint(input.tokens.accessToken);
  const fields = {
    status: "connected",
    external_account_id: hint,
    external_account_name: "Resend",
    scopes: input.tokens.scopes.length ? input.tokens.scopes : ["full_access"],
    connected_by: input.userId,
    connected_at: now,
    last_verified_at: now,
    last_error: null,
    revoked_at: null,
    refresh_lock_until: null,
    metadata: { client_id: input.client.clientId, client_kind: input.client.kind },
  };
  const { data: existing } = await admin
    .from("magic_provider_connections")
    .select("id")
    .eq("account_id", input.accountId)
    .eq("provider", "resend")
    .order("connected_at", { ascending: false, nullsFirst: false })
    .limit(1)
    .maybeSingle();
  let connectionId: string;
  if (existing) {
    connectionId = existing.id as string;
    const { error } = await admin.from("magic_provider_connections").update(fields).eq("id", connectionId).eq("account_id", input.accountId);
    if (error) throw new MagicError("internal", "Couldn't save the Resend connection.");
  } else {
    const { data, error } = await admin.from("magic_provider_connections").insert({ ...fields, account_id: input.accountId, provider: "resend" }).select("id").single();
    if (error || !data) throw new MagicError("internal", "Couldn't save the Resend connection.");
    connectionId = data.id as string;
  }
  await storeTokens(input.accountId, connectionId, input.tokens);
  await audit({ accountId: input.accountId, actorType: "user", actorUserId: input.userId, action: "resend.connected", summary: "Connected Resend" });
  return { connectionId };
}

async function markConnection(id: string, status: "expired" | "revoked" | "error", error: string | null) {
  await createAdminClient()
    .from("magic_provider_connections")
    .update({ status, last_error: error, ...(status === "revoked" ? { revoked_at: at() } : {}) })
    .eq("id", id);
}

/**
 * A valid access token (renewed within two minutes of expiry). Resend rotates
 * refresh tokens and revokes the whole grant if an old one is replayed, so
 * renewal runs behind a DB lease and the new refresh token is stored before
 * the access token is used.
 */
export async function resendAccessToken(accountId: string, connectionId?: string | null): Promise<{ token: string; connection: ResendConnection }> {
  if (!resendAvailable()) throw new MagicError("validation", "Resend isn't switched on in Magic Setup.");
  const connection = await getResendConnection(accountId, connectionId);
  if (!connection || connection.status !== "connected") throw new MagicError("validation", "Resend isn't connected. Connect it on the Connections page first.");
  const cfg = clientFor(connection);
  if (!cfg) throw new MagicError("validation", "Reconnect Resend on the Connections page.");
  const admin = createAdminClient();
  for (let attempt = 0; attempt < 16; attempt++) {
    const access = await getCredential(accountId, connection.id, "access_token");
    if (access && access.expiresAt && access.expiresAt.getTime() - Date.now() > 2 * 60_000) return { token: access.value, connection };
    const { data: leased } = await admin
      .from("magic_provider_connections")
      .update({ refresh_lock_until: new Date(Date.now() + 45_000).toISOString() })
      .eq("id", connection.id)
      .eq("account_id", accountId)
      .or(`refresh_lock_until.is.null,refresh_lock_until.lt.${at()}`)
      .select("id")
      .maybeSingle();
    if (!leased) {
      await sleep(500);
      continue;
    }
    try {
      // Another request may have renewed while we waited for the lease.
      const again = await getCredential(accountId, connection.id, "access_token");
      if (again && again.expiresAt && again.expiresAt.getTime() - Date.now() > 2 * 60_000) return { token: again.value, connection };
      const refresh = await getCredential(accountId, connection.id, "refresh_token");
      if (!refresh) {
        await markConnection(connection.id, "expired", "Resend access expired. Please reconnect.");
        throw new MagicError("validation", "Resend access has expired. Reconnect Resend on the Connections page.");
      }
      let tokens: ResendTokenSet;
      try {
        tokens = await refreshResendToken(cfg, refresh.value);
      } catch (e) {
        if (isDeadGrant(e)) {
          await markConnection(connection.id, "expired", "Resend refused to renew access. Please reconnect.");
          throw new MagicError("validation", "Resend access has expired. Reconnect Resend on the Connections page.");
        }
        throw new MagicError("internal", e instanceof ResendOAuthError && e.code === "unavailable" ? "Couldn't reach Resend to renew access. Try again shortly." : "Resend couldn't renew access right now. Try again shortly.");
      }
      await storeTokens(accountId, connection.id, tokens);
      return { token: tokens.accessToken, connection };
    } finally {
      await admin.from("magic_provider_connections").update({ refresh_lock_until: null }).eq("id", connection.id).eq("account_id", accountId);
    }
  }
  throw new MagicError("internal", "Resend access is being renewed. Try again in a moment.");
}

/** Disconnect: revoke the grant (best effort) and forget the tokens. Domains, keys and sending keep working. */
export async function disconnectResend(accountId: string, userId: string, connectionId: string): Promise<boolean> {
  const connection = await getResendConnection(accountId, connectionId);
  if (!connection) return false;
  const cfg = clientFor(connection);
  const refresh = await getCredential(accountId, connection.id, "refresh_token");
  if (cfg && refresh) await revokeResendGrant(cfg, refresh.value);
  await deleteCredentials(accountId, connection.id);
  await markConnection(connection.id, "revoked", null);
  await audit({ accountId, actorType: "user", actorUserId: userId, action: "resend.disconnected", summary: "Disconnected Resend. Your website keeps sending email with its own key." });
  return true;
}

export async function resendStatus(accountId: string): Promise<{ available: boolean; connected: boolean; problem: string | null }> {
  if (!resendAvailable()) return { available: false, connected: false, problem: null };
  const c = await getResendConnection(accountId);
  if (!c) return { available: true, connected: false, problem: null };
  if (c.status !== "connected") return { available: true, connected: false, problem: c.last_error ?? "Reconnect Resend." };
  try {
    await resendAccessToken(accountId, c.id);
    return { available: true, connected: true, problem: null };
  } catch (e) {
    return { available: true, connected: false, problem: e instanceof MagicError ? e.message : "Couldn't check Resend right now." };
  }
}

/** Origin-aware availability for the Connect button (metadata documents need https). */
export function resendConnectable(origin: string): boolean {
  return resendAvailable() && resendOAuthConfig(origin) !== null;
}

// ── Rows ────────────────────────────────────────────────────────────────────

async function loadRow(actor: Actor, projectId: string): Promise<EmailRow | null> {
  const { data } = await createAdminClient()
    .from("magic_email_configurations")
    .select(ROW_COLUMNS)
    .eq("account_id", actor.accountId)
    .eq("project_id", projectId)
    .eq("provider", "resend")
    .maybeSingle();
  if (!data) return null;
  const row = data as unknown as EmailRow;
  return { ...row, records: Array.isArray(row.records) ? row.records : [], steps: row.steps && typeof row.steps === "object" ? row.steps : {} };
}

async function patchRow(actor: Actor, id: string, patch: Partial<Omit<EmailRow, "id" | "account_id" | "project_id">>) {
  const { error } = await createAdminClient().from("magic_email_configurations").update(patch).eq("id", id).eq("account_id", actor.accountId);
  if (error) throw new MagicError("internal", "Couldn't save the email settings.");
}

async function takeLease(actor: Actor, id: string): Promise<boolean> {
  const { data } = await createAdminClient()
    .from("magic_email_configurations")
    .update({ lease_until: new Date(Date.now() + 60_000).toISOString() })
    .eq("id", id)
    .eq("account_id", actor.accountId)
    .or(`lease_until.is.null,lease_until.lt.${at()}`)
    .select("id")
    .maybeSingle();
  return !!data;
}

async function releaseLease(actor: Actor, id: string) {
  await createAdminClient().from("magic_email_configurations").update({ lease_until: null }).eq("id", id).eq("account_id", actor.accountId);
}

/** The website's main custom domain, if it has one (suggested as the sending domain). */
async function suggestedDomain(actor: Actor, project: ProjectRow): Promise<string | null> {
  const { data } = await createAdminClient()
    .from("magic_domains")
    .select("hostname, is_canonical")
    .eq("account_id", actor.accountId)
    .eq("project_id", project.id)
    .order("is_canonical", { ascending: false })
    .limit(1)
    .maybeSingle();
  const host = (data?.hostname as string | undefined) ?? project.primary_domain ?? project.setup_plan?.domain ?? null;
  const h = host ? normalizeHostname(host) : null;
  if (!h || isVercelProvidedHost(h)) return null;
  // Send from the organisational domain (www.shop.com → shop.com).
  return h.startsWith("www.") ? h.slice(4) : h;
}

function viewOf(row: EmailRow | null, conn: { available: boolean; connected: boolean; name: string | null; problem: string | null }, suggestion: string | null): EmailView {
  const steps = row ? { ...row.steps } : {};
  delete (steps as { verify_requested_at?: string }).verify_requested_at;
  const complete =
    !!row &&
    row.status === "verified" &&
    row.steps.api_key?.status === "done" &&
    ["done", "skipped"].includes(row.steps.vercel_env?.status ?? "") &&
    ["done", "skipped"].includes(row.steps.supabase_smtp?.status ?? "") &&
    row.steps.test_email?.status === "done";
  return {
    available: conn.available,
    connected: conn.connected,
    connectionName: conn.name,
    connectionProblem: conn.problem,
    configured: !!row,
    suggestedDomain: suggestion,
    domain: row?.sending_domain ?? null,
    fromAddress: row?.from_address ?? null,
    fromName: row?.from_name ?? null,
    region: row?.region ?? null,
    status: row?.status ?? null,
    statusText: row ? statusCopy(row.status, row.domain_status ?? undefined) : null,
    spf: row?.spf_status ?? "unknown",
    dkim: row?.dkim_status ?? "unknown",
    dmarc: row?.dmarc_status ?? "unknown",
    records: row?.records ?? [],
    steps,
    lastError: row?.last_error ?? null,
    lastCheckedAt: row?.last_checked_at ?? null,
    lastTestSentAt: row?.last_test_sent_at ?? null,
    complete,
  };
}

async function connInfo(accountId: string) {
  const available = resendAvailable();
  const c = available ? await getResendConnection(accountId) : null;
  return {
    available,
    connected: c?.status === "connected",
    name: c?.external_account_name ?? null,
    problem: c && c.status !== "connected" ? (c.last_error ?? "Reconnect Resend on the Connections page.") : null,
    id: c?.id ?? null,
  };
}

/** What the Email page and Claude see. Reads Magic's records only (no provider calls). */
export async function getProjectEmail(actor: Actor, projectId: string): Promise<EmailView> {
  const project = await getProject(actor, projectId);
  const [row, conn, suggestion] = await Promise.all([loadRow(actor, projectId), connInfo(actor.accountId), suggestedDomain(actor, project)]);
  return viewOf(row, conn, suggestion);
}

// ── Configure ───────────────────────────────────────────────────────────────

export type ConfigureInput = { domain?: string | null; fromLocal?: string | null; fromName?: string | null; region?: string | null };

async function findOrCreateResendDomain(token: string, domain: string, region: ResendRegion, knownId: string | null): Promise<ResendDomain> {
  if (knownId && DOMAIN_ID_RE.test(knownId)) {
    const got = await resendRequest<ResendDomain>(token, "GET", `/domains/${encodeURIComponent(knownId)}`, { allow: [404] });
    if (got.status === 200 && got.data?.name?.toLowerCase() === domain) return got.data;
  }
  // Adopt the domain if this Resend team already has it (a retry, or added by hand).
  const list = await resendRequest<{ data?: ResendDomain[] }>(token, "GET", "/domains?limit=100");
  const found = (list.data?.data ?? []).find((d) => d.name?.toLowerCase() === domain && d.id);
  if (found?.id) {
    const got = await resendRequest<ResendDomain>(token, "GET", `/domains/${encodeURIComponent(found.id)}`);
    return got.data;
  }
  try {
    const created = await resendRequest<ResendDomain>(token, "POST", "/domains", { body: { name: domain, region } });
    return created.data;
  } catch (e) {
    if (e instanceof ResendApiError) {
      const friendly = createDomainError(e.kind, e.message);
      if (friendly) throw new MagicError(e.kind === "quota" ? "limit_reached" : "validation", friendly);
    }
    toMagicError(e, `Couldn't add ${domain} to Resend.`);
  }
}

/** Register the sending domain with Resend and start verifying it. Safe to repeat. */
export async function configureEmail(actor: Actor, projectId: string, input: ConfigureInput = {}): Promise<EmailView> {
  assertWrite(actor);
  const project = await getProject(actor, projectId);
  const suggestion = await suggestedDomain(actor, project);
  const domain = normalizeHostname(input.domain ?? suggestion ?? "");
  if (!domain) {
    throw new MagicError("validation", suggestion ? "That doesn't look like a domain name, e.g. mybakery.com" : "Email needs your own domain. Connect one on the Domains page first, or enter it here.");
  }
  if (isVercelProvidedHost(domain)) throw new MagicError("validation", "Emails can't be sent from a .vercel.app address. Use your own domain.");
  const existing = await loadRow(actor, projectId);
  // Anything not given keeps what was saved before (for the same domain), else a sensible default.
  const same = existing?.sending_domain === domain ? existing : null;
  const blank = (x: string | null | undefined) => x === undefined || x === null || x.trim() === "";
  const local = blank(input.fromLocal) ? (same?.from_address?.split("@")[0] ?? "hello") : normaliseLocalPart(input.fromLocal);
  if (!local) throw new MagicError("validation", "The part before the @ can use letters, numbers, dots, dashes and underscores.");
  const fromName = blank(input.fromName) ? (same ? same.from_name : normaliseFromName(project.name)) : normaliseFromName(input.fromName);
  const region: ResendRegion = (RESEND_REGIONS as readonly string[]).includes(input.region ?? "")
    ? (input.region as ResendRegion)
    : (RESEND_REGIONS as readonly string[]).includes(same?.region ?? "")
      ? (same!.region as ResendRegion)
      : "us-east-1";

  if (existing && existing.sending_domain !== domain && existing.status === "verified") {
    throw new MagicError("validation", `Email already sends from ${existing.sending_domain}. Remove it on the Email page first if you want to use ${domain} instead.`);
  }
  const { token, connection } = await resendAccessToken(actor.accountId);

  let rd: ResendDomain;
  try {
    rd = await findOrCreateResendDomain(token, domain, region, existing?.sending_domain === domain ? existing.external_domain_id : null);
  } catch (e) {
    toMagicError(e, `Couldn't add ${domain} to Resend.`);
  }
  if (!rd.id || !DOMAIN_ID_RE.test(rd.id)) throw new MagicError("internal", "Resend didn't return the domain's id.");

  const records = emailRecords(rd);
  const fields = {
    connection_id: connection.id,
    sending_domain: domain,
    from_address: `${local}@${domain}`,
    from_name: fromName,
    external_domain_id: rd.id,
    region: (RESEND_REGIONS as readonly string[]).includes(rd.region ?? "") ? rd.region! : region,
    records,
    domain_status: rd.status ?? null,
    status: emailStatus(rd.status, records),
    last_error: null,
  };
  const admin = createAdminClient();
  let rowId: string;
  if (existing) {
    rowId = existing.id;
    const changedDomain = existing.sending_domain !== domain;
    await patchRow(actor, rowId, {
      ...fields,
      ...(changedDomain ? { steps: {}, api_key_id: null, spf_status: "unknown", dkim_status: "unknown", dmarc_status: "unknown", supabase_smtp: false, last_test_sent_at: null } : {}),
    });
    // The old domain's key belongs to the old domain: forget Magic's copy (the key itself stays in Resend).
    if (changedDomain) await admin.from("magic_credentials").delete().eq("account_id", actor.accountId).eq("project_id", projectId).eq("kind", "api_key");
  } else {
    const { data, error } = await admin
      .from("magic_email_configurations")
      .insert({ ...fields, account_id: actor.accountId, project_id: projectId, provider: "resend" })
      .select("id")
      .single();
    if (error || !data) {
      // Two requests at once: the unique index kept one row; carry on with it.
      const again = await loadRow(actor, projectId);
      if (!again) throw new MagicError("internal", "Couldn't save the email settings.");
      rowId = again.id;
    } else {
      rowId = data.id as string;
    }
  }
  await audit({
    accountId: actor.accountId,
    projectId,
    actorType: actor.via === "user" ? "user" : actor.via === "claude" ? "claude" : "system",
    actorUserId: actor.userId,
    action: "email.domain_registered",
    summary: `Registered ${domain} with Resend for sending email`,
  });
  return checkEmail(actor, projectId);
}

// ── DNS on Vercel (additive only) ───────────────────────────────────────────

type VRecord = { id: string; name: string; type: string; value: string; mxPriority?: number };

/** Add the records Resend needs on Vercel DNS. Never replaces or deletes. Returns problems to show, or null. */
async function addRecordsOnVercel(actor: Actor, projectId: string, zone: string, wanted: EmailRecord[]): Promise<{ added: number; problem: string | null }> {
  const t = await hostingTarget(actor, projectId);
  if (!t) return { added: 0, problem: null };
  let existing: VRecord[] = [];
  try {
    const { data } = await vercelRequest<{ records?: VRecord[] }>(t.token, "GET", `/v5/domains/${encodeURIComponent(zone)}/records?limit=100`, { teamId: t.teamId });
    existing = data.records ?? [];
  } catch (e) {
    return { added: 0, problem: `Couldn't read ${zone}'s records on Vercel: ${safeErrorMessage(e)}`.slice(0, 300) };
  }
  const norm = (v: string) => v.trim().replace(/^"|"$/g, "").replace(/\.$/, "").toLowerCase();
  const problems: string[] = [];
  let added = 0;
  for (const r of wanted) {
    const name = r.host === "@" ? "" : r.host;
    const same = existing.filter((x) => x.name === name);
    if (same.some((x) => x.type.toUpperCase() === r.type && norm(x.value) === norm(r.value))) continue;
    if (r.type === "CNAME" && same.length) {
      problems.push(`${r.fqdn} already has a ${same[0].type} record, so Magic didn't add the CNAME. Delete it in Vercel if it isn't needed.`);
      continue;
    }
    if (same.some((x) => x.type.toUpperCase() === "CNAME")) {
      problems.push(`${r.fqdn} is a CNAME on Vercel, so other records can't be added there.`);
      continue;
    }
    if (r.type === "MX" && same.some((x) => x.type.toUpperCase() === "MX")) {
      problems.push(`${r.fqdn} already has a different MX record. Magic won't replace it: check it in Vercel → Domains → ${zone}.`);
      continue;
    }
    if (r.type === "TXT" && r.value.toLowerCase().startsWith("v=spf1") && same.some((x) => x.type.toUpperCase() === "TXT" && norm(x.value).startsWith("v=spf1"))) {
      problems.push(`${r.fqdn} already has a different SPF record (a name can only have one). Magic won't replace it: check it in Vercel → Domains → ${zone}.`);
      continue;
    }
    if (r.purpose === "dmarc" && same.some((x) => x.type.toUpperCase() === "TXT" && isDmarc(x.value))) continue;
    try {
      await vercelRequest(t.token, "POST", `/v2/domains/${encodeURIComponent(zone)}/records`, {
        teamId: t.teamId,
        body: { name, type: r.type, value: r.value, ttl: 60, ...(r.type === "MX" ? { mxPriority: r.priority ?? 10 } : {}), comment: "Added by Magic Setup (email)" },
      });
      added++;
    } catch (e) {
      problems.push(`Couldn't add the ${r.type} record for ${r.fqdn}: ${safeErrorMessage(e)}`.slice(0, 300));
    }
  }
  return { added, problem: problems.length ? problems.join(" ").slice(0, 500) : null };
}

async function hasDmarc(domain: string): Promise<boolean | null> {
  try {
    const answers = await resolveDmarc(domain);
    return answers.some(isDmarc);
  } catch {
    return null;
  }
}

// ── Check / finish ──────────────────────────────────────────────────────────

async function ownerEmail(actor: Actor): Promise<string | null> {
  const admin = createAdminClient();
  let userId: string | null = actor.via === "user" ? actor.userId : null;
  if (!userId) {
    const { data } = await admin.from("magic_memberships").select("user_id").eq("account_id", actor.accountId).eq("role", "owner").limit(1).maybeSingle();
    userId = (data?.user_id as string | undefined) ?? null;
  }
  if (!userId) return null;
  const { data } = await admin.auth.admin.getUserById(userId);
  const email = data?.user?.email ?? null;
  return email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

async function sendTest(row: EmailRow, project: ProjectRow, apiKey: string, to: string, attempt: string): Promise<string | null> {
  const from = row.from_address!;
  const msg = testEmail({ websiteName: project.name, domain: row.sending_domain, fromAddress: from });
  const { data } = await resendRequest<{ id?: string }>(apiKey, "POST", "/emails", {
    body: { from: fromHeader(row.from_name, from), to: [to], subject: msg.subject, html: msg.html, text: msg.text, tags: [{ name: "source", value: "magic-setup-test" }] },
    // The automatic first test is sent at most once even if a retry repeats it.
    idempotencyKey: `magic-test-${row.id}-${attempt}`.slice(0, 256),
  });
  return typeof data?.id === "string" ? data.id : null;
}

async function ensureApiKey(actor: Actor, row: EmailRow, project: ProjectRow, token: string): Promise<string> {
  if (!row.connection_id) throw new MagicError("validation", "Reconnect Resend on the Connections page.");
  const stored = await getCredential(actor.accountId, row.connection_id, "api_key", row.project_id);
  if (stored && row.api_key_id) return stored.value;
  let created: { id?: string; token?: string };
  try {
    const res = await resendRequest<{ id?: string; token?: string }>(token, "POST", "/api-keys", {
      body: { name: `Magic Setup - ${project.name}`.slice(0, 50), permission: "sending_access", domain_id: row.external_domain_id },
    });
    created = res.data;
  } catch (e) {
    toMagicError(e, "Couldn't create a sending key in Resend.");
  }
  if (!created.token || !created.id) throw new MagicError("internal", "Resend didn't return the new key.");
  await putCredential(actor.accountId, row.connection_id, "api_key", created.token, null, row.project_id);
  await patchRow(actor, row.id, { api_key_id: created.id.slice(0, 100) });
  row.api_key_id = created.id;
  return created.token;
}

/**
 * Look at Resend again, add missing records on Vercel DNS, ask Resend to
 * verify, and once verified finish the setup. Safe to call repeatedly.
 */
export async function checkEmail(actor: Actor, projectId: string, opts: { sendTest?: boolean; readOnly?: boolean } = {}): Promise<EmailView> {
  const project = await getProject(actor, projectId);
  const row = await loadRow(actor, projectId);
  if (!row) return getProjectEmail(actor, projectId);
  if (!actor.canWrite) return getProjectEmail(actor, projectId);
  // readOnly: refresh what Resend and public DNS say, change nothing outside Magic.
  const finish = !opts.readOnly;
  if (!(await takeLease(actor, row.id))) {
    await sleep(1500);
    return getProjectEmail(actor, projectId);
  }
  const steps = { ...row.steps };
  let lastError: string | null = null;
  try {
    const { token } = await resendAccessToken(actor.accountId, row.connection_id);
    if (!row.external_domain_id || !DOMAIN_ID_RE.test(row.external_domain_id)) throw new MagicError("validation", "Set up the sending domain again on the Email page.");
    let rd: ResendDomain;
    try {
      const got = await resendRequest<ResendDomain>(token, "GET", `/domains/${encodeURIComponent(row.external_domain_id)}`, { allow: [404] });
      if (got.status === 404) throw new MagicError("validation", `${row.sending_domain} is no longer in your Resend team. Press “Set up email” to add it again.`);
      rd = got.data;
    } catch (e) {
      toMagicError(e, "Couldn't read the domain from Resend.");
    }
    let records = emailRecords(rd);
    let status = emailStatus(rd.status, records);
    const dmarc = await hasDmarc(row.sending_domain);

    if (status !== "verified" && finish) {
      // Workflow C: the domain's DNS is on Vercel, so add what's missing there.
      const zone = apexDomain(row.sending_domain);
      let onVercel = false;
      try {
        onVercel = (await detectDnsProvider(zone)).usesVercel;
      } catch {
        onVercel = false;
      }
      if (onVercel) {
        const needed = records.filter((r) => r.state !== "verified" && r.purpose !== "optional");
        if (dmarc === false) needed.push(dmarcRecord(row.sending_domain, false));
        const { added, problem } = await addRecordsOnVercel(actor, projectId, zone, needed);
        steps.dns = problem ? { status: "error", at: at(), message: problem } : { status: "done", at: at(), message: added ? `Added ${added} record${added === 1 ? "" : "s"} on Vercel.` : "Records are in place on Vercel." };
        if (problem) lastError = problem;
      }
      // Ask Resend to look (not_started means it never has). Don't nag it more than every 10 minutes.
      const last = steps.verify_requested_at ? new Date(steps.verify_requested_at).getTime() : 0;
      if (rd.status === "not_started" || rd.status === "failed" || Date.now() - last > 10 * 60_000) {
        try {
          await resendRequest(token, "POST", `/domains/${encodeURIComponent(row.external_domain_id)}/verify`, { allow: [409] });
          steps.verify_requested_at = at();
          if (rd.status === "not_started" || rd.status === "failed") {
            rd = { ...rd, status: "pending" };
            status = emailStatus(rd.status, records);
          }
        } catch (e) {
          lastError = lastError ?? `Couldn't ask Resend to check the records: ${safeErrorMessage(e)}`.slice(0, 300);
        }
      }
    }

    // DMARC is shown as a recommendation either way.
    records = [...records.filter((r) => r.purpose !== "dmarc"), dmarcRecord(row.sending_domain, dmarc === true)];
    const sum = checkSummary(records);
    await patchRow(actor, row.id, {
      records,
      domain_status: rd.status ?? null,
      status,
      spf_status: sum.spf,
      dkim_status: sum.dkim,
      dmarc_status: dmarc === null ? "unknown" : dmarc ? "pass" : "missing",
      last_checked_at: at(),
    });
    row.status = status;

    if (status === "verified" && finish) {
      // 1. A sending-only key limited to this domain.
      let apiKey: string | null = null;
      try {
        apiKey = await ensureApiKey(actor, row, project, token);
        steps.api_key = { status: "done", at: steps.api_key?.status === "done" ? steps.api_key.at : at(), message: "A sending-only key limited to this domain." };
      } catch (e) {
        steps.api_key = { status: "error", at: at(), message: safeErrorMessage(e).slice(0, 300) };
        lastError = steps.api_key.message ?? null;
      }

      // 2. The website's settings on Vercel.
      if (apiKey && steps.vercel_env?.status !== "done") {
        try {
          const target = await hostingTarget(actor, projectId);
          if (!target) {
            steps.vercel_env = { status: "skipped", at: at(), message: "The website isn't on Vercel yet." };
          } else if ((await envSetByOthers(actor, projectId, "RESEND_API_KEY", "resend")) !== false) {
            steps.vercel_env = { status: "skipped", at: at(), message: "The website already has a RESEND_API_KEY that Magic didn't set, so Magic left it alone." };
          } else {
            await setProjectEnv(actor, projectId, [
              { key: "RESEND_API_KEY", value: apiKey, targets: ["production", "preview"], secret: true, source: "resend" },
              { key: "EMAIL_FROM", value: fromHeader(row.from_name, row.from_address!), targets: ["production", "preview"], secret: false, source: "resend" },
            ]);
            let note = "Saved RESEND_API_KEY (secret) and EMAIL_FROM on Vercel.";
            try {
              await deployLatest(actor, projectId);
              note += " Republishing so the website picks them up.";
            } catch {
              note += " They take effect the next time the website is published.";
            }
            steps.vercel_env = { status: "done", at: at(), message: note };
          }
        } catch (e) {
          steps.vercel_env = { status: "error", at: at(), message: safeErrorMessage(e).slice(0, 300) };
          lastError = lastError ?? steps.vercel_env.message ?? null;
        }
      }

      // 3. Sign-in emails from the database.
      if (apiKey && steps.supabase_smtp?.status !== "done") {
        if (!project.setup_plan?.features.auth) {
          steps.supabase_smtp = { status: "skipped", at: at(), message: "The website has no user accounts, so there are no sign-in emails." };
        } else {
          try {
            const r = await configureAuthSmtp(actor, projectId, { apiKey, fromAddress: row.from_address!, fromName: row.from_name });
            steps.supabase_smtp = { status: r.status === "done" ? "done" : "skipped", at: at(), message: r.message };
            if (r.status === "done") await patchRow(actor, row.id, { supabase_smtp: true });
          } catch (e) {
            steps.supabase_smtp = { status: "error", at: at(), message: safeErrorMessage(e).slice(0, 300) };
            lastError = lastError ?? steps.supabase_smtp.message ?? null;
          }
        }
      }

      // 4. A test email to the account owner (once, or when asked).
      if (apiKey && (opts.sendTest || steps.test_email?.status !== "done")) {
        const to = await ownerEmail(actor);
        if (!to) {
          steps.test_email = { status: "error", at: at(), message: "Couldn't find an email address to send the test to." };
        } else {
          try {
            await sendTest(row, project, apiKey, to, opts.sendTest ? String(Date.now()) : `first-${row.api_key_id ?? "key"}-${steps.test_email?.status === "error" ? Date.parse(steps.test_email.at) || 0 : 0}`);
            steps.test_email = { status: "done", at: at(), message: `Sent a test email to ${to}. Check the inbox (and the spam folder).` };
            await patchRow(actor, row.id, { last_test_sent_at: at() });
            await audit({
              accountId: actor.accountId,
              projectId,
              actorType: actor.via === "user" ? "user" : actor.via === "claude" ? "claude" : "system",
              actorUserId: actor.userId,
              action: "email.test_sent",
              summary: `Sent a test email from ${row.from_address}`,
            });
          } catch (e) {
            steps.test_email = { status: "error", at: at(), message: `The test email didn't send: ${safeErrorMessage(e)}`.slice(0, 300) };
            lastError = lastError ?? steps.test_email.message ?? null;
          }
        }
      }
    }
  } catch (e) {
    lastError = e instanceof MagicError ? e.message : safeErrorMessage(e);
    if (!(e instanceof MagicError)) console.error("magic email check failed:", lastError);
  } finally {
    await createAdminClient()
      .from("magic_email_configurations")
      .update({ steps, last_error: lastError ? lastError.slice(0, 500) : null, lease_until: null })
      .eq("id", row.id)
      .eq("account_id", actor.accountId);
  }
  return getProjectEmail(actor, projectId);
}

/** Send another test email (to the person asking, or the owner when Claude/setup asks). */
export async function sendTestEmail(actor: Actor, projectId: string): Promise<EmailView> {
  assertWrite(actor);
  await getProject(actor, projectId); // ownership first, so another workspace's id reads as "not found"
  const row = await loadRow(actor, projectId);
  if (!row) throw new MagicError("validation", "Set up email first.");
  if (row.status !== "verified") throw new MagicError("validation", "The domain isn't verified yet, so a test can't be sent. Add the DNS records first.");
  const view = await checkEmail(actor, projectId, { sendTest: true });
  if (view.steps.test_email?.status !== "done") throw new MagicError("internal", view.steps.test_email?.message ?? "The test email didn't send.");
  return view;
}

/**
 * Stop managing email for this website. Only Magic's own record and its copy
 * of the key are removed: Resend keeps the domain and the website keeps
 * sending with its key, so nothing stops working.
 */
export async function removeEmail(actor: Actor, projectId: string): Promise<EmailView> {
  assertWrite(actor);
  await getProject(actor, projectId);
  const row = await loadRow(actor, projectId);
  if (!row) return getProjectEmail(actor, projectId);
  const admin = createAdminClient();
  await admin.from("magic_credentials").delete().eq("account_id", actor.accountId).eq("project_id", projectId).eq("kind", "api_key");
  await admin.from("magic_email_configurations").delete().eq("id", row.id).eq("account_id", actor.accountId);
  await audit({
    accountId: actor.accountId,
    projectId,
    actorType: actor.via === "user" ? "user" : actor.via === "claude" ? "claude" : "system",
    actorUserId: actor.userId,
    action: "email.removed",
    summary: `Stopped managing email for ${row.sending_domain} (Resend and the website were not changed)`,
  });
  return getProjectEmail(actor, projectId);
}

/** For Claude: a short, secret-free description. */
export function describeEmail(v: EmailView): Record<string, unknown> {
  return {
    resend: v.available ? (v.connected ? "connected" : (v.connectionProblem ?? "not connected")) : "switched off",
    configured: v.configured,
    domain: v.domain,
    suggested_domain: v.configured ? undefined : v.suggestedDomain,
    from: v.fromAddress,
    status: v.status,
    status_text: v.statusText,
    checks: { spf: v.spf, dkim: v.dkim, dmarc: v.dmarc },
    records: v.records.map((r) => ({ type: r.type, host: r.host, name: r.fqdn, value: r.value, priority: r.priority ?? undefined, state: r.state, required: r.required, purpose: r.label })),
    steps: v.steps,
    last_error: v.lastError,
    last_test_sent_at: v.lastTestSentAt,
    complete: v.complete,
  };
}
