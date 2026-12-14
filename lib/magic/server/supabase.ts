// Supabase service for Magic Setup (Stage 5).
//
// Acts in the customer's own Supabase organization through Magic's OAuth app.
// The grant covers one organization; tokens are short-lived and renewed with
// the refresh token under a DB lease (only one request renews at a time).
//
// Nothing that costs money or changes a database runs without a person's
// approval: requestDatabase / requestMigration only create an approval
// request holding the exact parameters; runApproved* executes exactly that
// plan once it has been approved (see ./approvals.ts).
//
// Idempotency: a database is recorded as `creating` (with its password,
// encrypted) BEFORE Supabase is asked to create it, so a retry after a crash
// adopts the project Supabase already made instead of creating a second one.
// The follow-up steps (keys → Vercel settings → sign-in URLs → starter
// tables → redeploy) are tracked per step and re-run until each is done.

import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { supabaseOAuthConfig } from "../providers/supabase/config";
import { supabaseRequest, SupabaseApiError } from "../providers/supabase/api";
import { refreshSupabaseToken, revokeSupabaseGrant, SupabaseOAuthError, type SupabaseTokenSet } from "../providers/supabase/oauth";
import { ProviderError } from "../providers/types";
import { baselineMigrations, type BaselineMigration } from "../templates/supabase-baseline";
import { reviewSql, type SqlReview } from "../sql-safety";
import { randomToken } from "../crypto";
import { redactString } from "../redact";
import { putCredential, getCredential, deleteCredentials } from "./credentials";
import { audit } from "./audit";
import { MagicError, getProject, type Actor, type ProjectRow } from "./projects";
import { requestApproval, type ApprovalRow } from "./approvals";
import { getProjectHosting, setProjectEnv, deployLatest } from "./vercel";

// ── Types ───────────────────────────────────────────────────────────────────

export type SupabaseOrg = { slug: string; name: string };

export type SupabaseConnection = {
  id: string;
  account_id: string;
  status: string;
  external_account_id: string | null;
  external_account_name: string | null;
  metadata: { organizations?: SupabaseOrg[]; project_refs?: string[] | null } | null;
  last_error: string | null;
};

export type StepName = "keys" | "vercel_env" | "auth_urls" | "starter_tables" | "redeploy";
export type StepState = { status: "done" | "skipped" | "error"; at: string; message?: string };

export type DatabaseInfo = {
  ref: string | null;
  name: string;
  organization: string | null;
  region: string | null;
  status: "creating" | "provisioning" | "finishing" | "ready" | "error";
  providerStatus: string | null;
  apiUrl: string | null;
  dashboardUrl: string | null;
  steps: Partial<Record<StepName, StepState>>;
  problem: string | null;
  createdAt: string;
};

export type DatabasePlan = {
  connectionId: string;
  organization: SupabaseOrg & { plan: string | null };
  projectName: string;
  free: boolean;
  costNotes: string[];
  blocked: string | null;
  steps: string[];
  baseline: BaselineMigration[];
};

type ResourceRow = {
  id: string;
  connection_id: string | null;
  external_id: string;
  external_name: string | null;
  external_url: string | null;
  status: string;
  metadata: Record<string, unknown>;
  created_at: string;
  lease_until?: string | null;
};

type SbProject = { id?: string; ref?: string; name: string; organization_id?: string; organization_slug?: string; region?: string; status?: string; created_at?: string };
type SbApiKey = { api_key?: string | null; name?: string; type?: string | null };

export const SUPABASE_DASHBOARD = "https://supabase.com/dashboard";
const REF_RE = /^[a-z0-9]{20}$/;
const ORG_SLUG_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RESOURCE_COLUMNS = "id, connection_id, external_id, external_name, external_url, status, metadata, created_at, lease_until";

export function supabaseAvailable(): boolean {
  return supabaseOAuthConfig() !== null;
}

function toMagicError(e: unknown, fallback: string): never {
  if (e instanceof MagicError) throw e;
  if (e instanceof ProviderError) {
    const msg: Record<string, string> = {
      unauthorised: "Supabase access has expired. Reconnect Supabase on the Connections page.",
      forbidden: "Magic Setup doesn't have permission for that in your Supabase organization. Reconnect Supabase and allow access.",
      not_found: "Supabase couldn't find that project. It may have been deleted, or Magic Setup can no longer see it.",
      rate_limited: "Supabase is asking Magic to slow down. Try again in a minute or two.",
      unavailable: "Supabase isn't responding right now. Try again shortly.",
      quota:
        "Supabase refused because your plan's limit was reached. Free accounts get two free projects (paused projects don't count). Pause or delete a project you don't need, or upgrade the organization, then try again.",
    };
    throw new MagicError(e.kind === "quota" ? "limit_reached" : e.kind === "validation" || e.kind === "conflict" ? "validation" : "internal", msg[e.kind] ?? `${fallback} ${e.message}`);
  }
  throw new MagicError("internal", fallback);
}

export function supabaseProjectName(raw: string): string {
  const s = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40)
    .replace(/-$/, "");
  return s || "magic-website";
}

/** A database password Supabase will accept: long, random, mixed character classes. */
export function generateDbPassword(): string {
  return `Mg${randomToken(24).replace(/[-_]/g, "x")}9a`;
}

export function apiUrlFor(ref: string): string {
  return `https://${ref}.supabase.co`;
}

/** Map Supabase's project status to Magic's simple states. */
export function mapProjectStatus(raw: string | null | undefined): "provisioning" | "ready" | "error" | "paused" | "unknown" {
  switch (raw) {
    case "ACTIVE_HEALTHY":
      return "ready";
    case "COMING_UP":
    case "RESTORING":
    case "UPGRADING":
    case "RESTARTING":
    case "RESIZING":
      return "provisioning";
    case "INIT_FAILED":
    case "RESTORE_FAILED":
    case "REMOVED":
    case "ACTIVE_UNHEALTHY":
      return "error";
    case "INACTIVE":
    case "PAUSING":
    case "PAUSE_FAILED":
    case "GOING_DOWN":
      return "paused";
    default:
      return "unknown";
  }
}

/** Pick the browser-safe key: a publishable key, else the legacy anon key. Never a secret key. */
export function pickPublishableKey(keys: SbApiKey[] | null | undefined): string | null {
  const list = Array.isArray(keys) ? keys : [];
  const pub = list.find((k) => k.type === "publishable" && k.api_key);
  if (pub?.api_key) return pub.api_key;
  const anon = list.find((k) => (k.type === "legacy" || !k.type) && k.name === "anon" && k.api_key);
  return anon?.api_key ?? null;
}

export function costNotesFor(plan: string | null): { free: boolean; notes: string[] } {
  const p = (plan ?? "").toLowerCase();
  if (p === "free") {
    return {
      free: true,
      notes: [
        "Free on Supabase's Free plan.",
        "Each person gets two free projects across every organization they own or administer. Paused projects don't count toward that limit.",
        "Free projects pause after about a week without activity (Supabase emails a warning first); you can restore them from the Supabase dashboard.",
      ],
    };
  }
  if (!p) return { free: false, notes: ["Magic couldn't confirm your Supabase plan. A new project may add a charge to your Supabase bill; check your organization's billing page first."] };
  const label = p.charAt(0).toUpperCase() + p.slice(1);
  return {
    free: false,
    notes: [
      `Your organization is on Supabase's ${label} plan, so a new project adds its compute cost to your Supabase bill every month until it's deleted.`,
      "See supabase.com/pricing for current prices. Magic Setup doesn't charge for this.",
    ],
  };
}

// ── Connections + tokens ────────────────────────────────────────────────────

const CONN_COLUMNS = "id, account_id, status, external_account_id, external_account_name, metadata, last_error";

export async function listSupabaseConnections(accountId: string): Promise<SupabaseConnection[]> {
  const { data } = await createAdminClient()
    .from("magic_provider_connections")
    .select(CONN_COLUMNS)
    .eq("account_id", accountId)
    .eq("provider", "supabase")
    .in("status", ["connected", "expired", "error"])
    .order("connected_at", { ascending: false, nullsFirst: false });
  return (data ?? []) as SupabaseConnection[];
}

async function getSupabaseConnection(accountId: string, connectionId?: string | null): Promise<SupabaseConnection | null> {
  const all = await listSupabaseConnections(accountId);
  if (connectionId) return all.find((c) => c.id === connectionId) ?? null;
  return all.find((c) => c.status === "connected") ?? all[0] ?? null;
}

function parseOrgs(data: unknown): SupabaseOrg[] {
  if (!Array.isArray(data)) return [];
  const out: SupabaseOrg[] = [];
  for (const o of data as { id?: unknown; slug?: unknown; name?: unknown }[]) {
    const slug = typeof o.slug === "string" && o.slug ? o.slug : typeof o.id === "string" ? o.id : null;
    if (!slug || !ORG_SLUG_RE.test(slug)) continue;
    out.push({ slug, name: typeof o.name === "string" && o.name ? o.name.slice(0, 120) : slug });
  }
  return out;
}

async function storeTokens(accountId: string, connectionId: string, t: SupabaseTokenSet) {
  await putCredential(accountId, connectionId, "access_token", t.accessToken, t.accessExpiresAt);
  if (t.refreshToken) await putCredential(accountId, connectionId, "refresh_token", t.refreshToken, null);
}

/** After the OAuth callback: find which organization was granted, upsert the connection, store tokens. */
export async function saveSupabaseAuthorisation(input: { accountId: string; userId: string; tokens: SupabaseTokenSet }): Promise<{ connectionId: string; name: string }> {
  let orgs: SupabaseOrg[];
  try {
    const { data } = await supabaseRequest<unknown>(input.tokens.accessToken, "GET", "/v1/organizations");
    orgs = parseOrgs(data);
  } catch (e) {
    toMagicError(e, "Couldn't read your Supabase organization.");
  }
  if (!orgs.length) throw new MagicError("validation", "Supabase didn't share an organization with Magic Setup. Connect again and choose an organization.");
  const primary = orgs[0];
  const admin = createAdminClient();
  const now = new Date().toISOString();
  const fields = {
    status: "connected",
    external_account_name: orgs.length === 1 ? primary.name : `${primary.name} +${orgs.length - 1}`,
    connected_by: input.userId,
    connected_at: now,
    last_verified_at: now,
    last_error: null,
    revoked_at: null,
    refresh_lock_until: null,
    metadata: { organizations: orgs.slice(0, 20), project_refs: input.tokens.projectRefs },
  };
  const { data: existing } = await admin
    .from("magic_provider_connections")
    .select("id")
    .eq("account_id", input.accountId)
    .eq("provider", "supabase")
    .eq("external_account_id", primary.slug)
    .order("connected_at", { ascending: false, nullsFirst: false })
    .limit(1)
    .maybeSingle();
  let connectionId: string;
  if (existing) {
    connectionId = existing.id as string;
    const { error } = await admin.from("magic_provider_connections").update(fields).eq("id", connectionId).eq("account_id", input.accountId);
    if (error) throw new MagicError("internal", "Couldn't save the Supabase connection.");
  } else {
    const { data, error } = await admin
      .from("magic_provider_connections")
      .insert({ ...fields, account_id: input.accountId, provider: "supabase", external_account_id: primary.slug })
      .select("id")
      .single();
    if (error || !data) throw new MagicError("internal", "Couldn't save the Supabase connection.");
    connectionId = data.id as string;
  }
  await storeTokens(input.accountId, connectionId, input.tokens);
  await audit({
    accountId: input.accountId,
    actorType: "user",
    actorUserId: input.userId,
    action: "supabase.connected",
    summary: `Connected Supabase organization ${fields.external_account_name}`,
  });
  return { connectionId, name: fields.external_account_name };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function markConnection(id: string, status: "expired" | "revoked" | "error", error: string | null) {
  await createAdminClient()
    .from("magic_provider_connections")
    .update({ status, last_error: error, ...(status === "revoked" ? { revoked_at: new Date().toISOString() } : {}) })
    .eq("id", id);
}

/**
 * A valid access token for a Supabase connection, renewed when within five
 * minutes of expiry. Whether Supabase rotates refresh tokens isn't
 * documented, so renewal is serialised behind a DB lease and any newly
 * returned refresh token replaces the old one.
 */
export async function supabaseAccessToken(accountId: string, connectionId?: string | null): Promise<{ token: string; connection: SupabaseConnection }> {
  const cfg = supabaseOAuthConfig();
  if (!cfg) throw new MagicError("validation", "Supabase isn't switched on in Magic Setup yet.");
  const connection = await getSupabaseConnection(accountId, connectionId);
  if (!connection || connection.status !== "connected") {
    throw new MagicError("validation", "Supabase isn't connected. Connect it on the Connections page first.");
  }
  const admin = createAdminClient();
  for (let attempt = 0; attempt < 12; attempt++) {
    const access = await getCredential(accountId, connection.id, "access_token");
    if (access && (!access.expiresAt || access.expiresAt.getTime() - Date.now() > 5 * 60_000)) return { token: access.value, connection };
    const nowIso = new Date().toISOString();
    const { data: leased } = await admin
      .from("magic_provider_connections")
      .update({ refresh_lock_until: new Date(Date.now() + 30_000).toISOString() })
      .eq("id", connection.id)
      .or(`refresh_lock_until.is.null,refresh_lock_until.lt.${nowIso}`)
      .select("id")
      .maybeSingle();
    if (!leased) {
      await sleep(500);
      continue;
    }
    try {
      const refresh = await getCredential(accountId, connection.id, "refresh_token");
      if (!refresh) {
        await markConnection(connection.id, "expired", "Supabase access expired. Please reconnect.");
        throw new MagicError("validation", "Supabase access has expired. Reconnect Supabase on the Connections page.");
      }
      let tokens: SupabaseTokenSet;
      try {
        tokens = await refreshSupabaseToken(cfg, refresh.value);
      } catch (e) {
        if (e instanceof SupabaseOAuthError && e.code !== "unavailable" && !e.code.startsWith("http_5") && e.code !== "http_429") {
          await markConnection(connection.id, "expired", "Supabase refused to renew access. Please reconnect.");
          throw new MagicError("validation", "Supabase access has expired. Reconnect Supabase on the Connections page.");
        }
        throw new MagicError("internal", "Couldn't reach Supabase to renew access. Try again shortly.");
      }
      await storeTokens(accountId, connection.id, tokens);
      return { token: tokens.accessToken, connection };
    } finally {
      await admin.from("magic_provider_connections").update({ refresh_lock_until: null }).eq("id", connection.id);
    }
  }
  throw new MagicError("internal", "Supabase access is being renewed. Try again in a moment.");
}

/** Disconnect: revoke the grant at Supabase (best effort) and forget the tokens. Databases keep running. */
export async function disconnectSupabase(accountId: string, userId: string, connectionId: string): Promise<boolean> {
  const connection = await getSupabaseConnection(accountId, connectionId);
  if (!connection) return false;
  const cfg = supabaseOAuthConfig();
  const refresh = await getCredential(accountId, connection.id, "refresh_token");
  if (cfg && refresh) await revokeSupabaseGrant(cfg, refresh.value);
  await deleteCredentials(accountId, connection.id);
  await markConnection(connection.id, "revoked", null);
  await audit({
    accountId,
    actorType: "user",
    actorUserId: userId,
    action: "supabase.disconnected",
    summary: `Disconnected Supabase (${connection.external_account_name ?? "organization"}). Your databases keep running.`,
  });
  return true;
}

export async function supabaseStatus(accountId: string): Promise<{ available: boolean; connections: { name: string | null; status: string; problem: string | null }[] }> {
  if (!supabaseAvailable()) return { available: false, connections: [] };
  const out = [];
  for (const c of await listSupabaseConnections(accountId)) {
    let status = c.status;
    let problem = c.last_error;
    if (c.status === "connected") {
      try {
        await supabaseAccessToken(accountId, c.id);
      } catch (e) {
        status = "error";
        problem = e instanceof MagicError ? e.message : "Couldn't check Supabase right now.";
      }
    }
    out.push({ name: c.external_account_name, status, problem });
  }
  return { available: true, connections: out };
}

// ── Database resource ───────────────────────────────────────────────────────

async function dbResource(actor: Actor, projectId: string): Promise<ResourceRow | null> {
  const { data } = await createAdminClient()
    .from("magic_provider_resources")
    .select(RESOURCE_COLUMNS)
    .eq("account_id", actor.accountId)
    .eq("project_id", projectId)
    .eq("provider", "supabase")
    .eq("resource_type", "supabase_project")
    .in("status", ["creating", "active", "error"])
    .limit(1)
    .maybeSingle();
  return (data as ResourceRow | null) ?? null;
}

async function patchResource(actor: Actor, id: string, patch: Partial<Pick<ResourceRow, "external_id" | "external_name" | "external_url" | "status" | "metadata">>) {
  await createAdminClient().from("magic_provider_resources").update(patch).eq("id", id).eq("account_id", actor.accountId);
}

function stepsOf(row: ResourceRow): Partial<Record<StepName, StepState>> {
  const s = row.metadata?.steps;
  return s && typeof s === "object" ? (s as Partial<Record<StepName, StepState>>) : {};
}

const REQUIRED_STEPS: StepName[] = ["keys", "starter_tables"];

function databaseInfo(row: ResourceRow): DatabaseInfo {
  const ref = REF_RE.test(row.external_id) ? row.external_id : null;
  const providerStatus = typeof row.metadata?.provider_status === "string" ? (row.metadata.provider_status as string) : null;
  const steps = stepsOf(row);
  let status: DatabaseInfo["status"];
  if (row.status === "error") status = "error";
  else if (row.status === "active") status = "ready";
  else if (!ref) status = "creating";
  else if (mapProjectStatus(providerStatus) === "ready") status = "finishing";
  else status = "provisioning";
  const failed = Object.entries(steps).find(([, v]) => v?.status === "error");
  return {
    ref,
    name: row.external_name ?? "database",
    organization: typeof row.metadata?.organization_name === "string" ? (row.metadata.organization_name as string) : null,
    region: typeof row.metadata?.region === "string" ? (row.metadata.region as string) : null,
    status,
    providerStatus,
    apiUrl: ref ? apiUrlFor(ref) : null,
    dashboardUrl: ref ? `${SUPABASE_DASHBOARD}/project/${ref}` : null,
    steps,
    problem: typeof row.metadata?.problem === "string" ? (row.metadata.problem as string) : failed ? `${failed[0]}: ${failed[1]?.message ?? "failed"}` : null,
    createdAt: row.created_at,
  };
}

/** The website's database. With `live`, also advances provisioning and the follow-up steps. */
export async function getProjectDatabase(actor: Actor, projectId: string, opts: { live?: boolean } = {}): Promise<DatabaseInfo | null> {
  await getProject(actor, projectId);
  const row = await dbResource(actor, projectId);
  if (!row) return null;
  const pending = row.status === "creating" || Object.values(stepsOf(row)).some((s) => s?.status !== "done" && s?.status !== "skipped") || needsRecheck(row);
  if (opts.live && actor.canWrite && pending) {
    try {
      await advanceDatabase(actor, projectId);
    } catch (e) {
      if (!(e instanceof MagicError)) throw e;
      const fresh = await dbResource(actor, projectId);
      return fresh ? { ...databaseInfo(fresh), problem: databaseInfo(fresh).problem ?? e.message } : null;
    }
    const fresh = await dbResource(actor, projectId);
    return fresh ? databaseInfo(fresh) : null;
  }
  return databaseInfo(row);
}

/** Skipped steps whose precondition may now be met (website went on Vercel, got a live URL). */
function needsRecheck(row: ResourceRow): boolean {
  const s = stepsOf(row);
  return row.status === "active" && (s.vercel_env?.status === "skipped" || s.auth_urls?.status === "skipped");
}

// ── Plan + approval request ─────────────────────────────────────────────────

async function orgPlan(token: string, slug: string): Promise<string | null> {
  try {
    const { data } = await supabaseRequest<{ plan?: string }>(token, "GET", `/v1/organizations/${encodeURIComponent(slug)}`);
    return typeof data?.plan === "string" ? data.plan : null;
  } catch (e) {
    if (e instanceof SupabaseApiError && e.kind === "not_found") throw new MagicError("validation", "Magic Setup can't see that Supabase organization. Reconnect Supabase and choose it.");
    return null;
  }
}

async function listOrgProjects(token: string, slug: string): Promise<SbProject[]> {
  const { data } = await supabaseRequest<SbProject[]>(token, "GET", "/v1/projects");
  return (Array.isArray(data) ? data : []).filter((p) => (p.organization_slug ?? p.organization_id) === slug);
}

/** What creating the website's database would do and cost. Read-only. */
export async function planDatabase(actor: Actor, projectId: string, opts: { connectionId?: string | null; organizationSlug?: string | null } = {}): Promise<DatabasePlan> {
  const project = await getProject(actor, projectId);
  const { token, connection } = await supabaseAccessToken(actor.accountId, opts.connectionId);
  const orgs = connection.metadata?.organizations ?? [];
  const org = opts.organizationSlug ? orgs.find((o) => o.slug === opts.organizationSlug) : orgs[0];
  if (!org) throw new MagicError("validation", "Choose a Supabase organization Magic Setup is connected to.");
  try {
    const plan = await orgPlan(token, org.slug);
    const projects = await listOrgProjects(token, org.slug);
    const { free, notes } = costNotesFor(plan);
    const active = projects.filter((p) => !["INACTIVE", "PAUSING", "REMOVED", "GOING_DOWN"].includes(String(p.status)));
    const blocked =
      free && active.length >= 2
        ? `This free organization already has ${active.length} active projects, and Supabase allows two free projects per person. Pause or delete one in Supabase, or upgrade the organization, then try again.`
        : null;
    const base = supabaseProjectName(project.slug);
    const taken = new Set(projects.map((p) => p.name));
    const projectName = taken.has(base) ? `${base.slice(0, 35)}-${randomToken(3).toLowerCase().replace(/[^a-z0-9]/g, "x").slice(0, 4)}` : base;
    const baseline = project.setup_plan ? baselineMigrations(project.setup_plan) : [];
    const hosting = await getProjectHosting(actor, projectId);
    const steps = [
      `Create a Supabase project named “${projectName}” in ${org.name}, with a strong random database password that Magic stores encrypted.`,
      "Wait for Supabase to finish setting it up (usually a couple of minutes).",
      hosting?.status === "active"
        ? "Add the database address and its public (browser-safe) key to the website's Vercel settings. The secret key is never copied anywhere."
        : "When the website is on Vercel, add the database address and its public key to its settings.",
      ...(project.setup_plan?.features.auth ? ["Point sign-in emails back to the website's live address."] : []),
      ...(baseline.length ? [`Create the starter tables (${baseline.map((b) => b.name).join(", ")}) with row-level security on every table.`] : []),
      ...(hosting?.status === "active" ? ["Redeploy the website so it picks up the new settings."] : []),
    ];
    return { connectionId: connection.id, organization: { ...org, plan }, projectName, free, costNotes: notes, blocked, steps, baseline };
  } catch (e) {
    toMagicError(e, "Couldn't check your Supabase organization.");
  }
}

/** Ask the user to approve creating the database. Creates nothing at Supabase. */
export async function requestDatabase(
  actor: Actor,
  projectId: string,
  opts: { connectionId?: string | null; organizationSlug?: string | null } = {}
): Promise<{ approval: ApprovalRow; plan: DatabasePlan; reused: boolean }> {
  if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not change websites.");
  const existing = await dbResource(actor, projectId);
  if (existing) throw new MagicError("validation", "This website already has a database.");
  const plan = await planDatabase(actor, projectId, opts);
  if (plan.blocked) throw new MagicError("limit_reached", plan.blocked);
  const { approval, reused } = await requestApproval(actor, {
    projectId,
    action: "supabase.create_database",
    risk: plan.free ? "medium" : "high",
    summary: `Create the database “${plan.projectName}” in Supabase (${plan.organization.name})${plan.free ? ", free plan" : ", adds a monthly charge"}`,
    plan: {
      connection_id: plan.connectionId,
      organization_slug: plan.organization.slug,
      organization_name: plan.organization.name,
      organization_plan: plan.organization.plan,
      project_name: plan.projectName,
      free: plan.free,
      cost_notes: plan.costNotes,
      steps: plan.steps,
      baseline: plan.baseline,
    },
  });
  return { approval, plan, reused };
}

// ── Execution (only from an approved request) ───────────────────────────────

type CreatePlan = {
  connection_id: string;
  organization_slug: string;
  organization_name: string;
  project_name: string;
  baseline: BaselineMigration[];
};

function parseCreatePlan(plan: Record<string, unknown>): CreatePlan {
  const p = plan as Partial<CreatePlan>;
  if (
    typeof p.connection_id !== "string" ||
    typeof p.organization_slug !== "string" ||
    !ORG_SLUG_RE.test(p.organization_slug) ||
    typeof p.project_name !== "string" ||
    p.project_name !== supabaseProjectName(p.project_name) ||
    !Array.isArray(p.baseline)
  ) {
    throw new MagicError("validation", "This approval request is malformed.");
  }
  return {
    connection_id: p.connection_id,
    organization_slug: p.organization_slug,
    organization_name: typeof p.organization_name === "string" ? p.organization_name : p.organization_slug,
    project_name: p.project_name,
    baseline: p.baseline.filter((b): b is BaselineMigration => !!b && typeof b.name === "string" && typeof b.sql === "string"),
  };
}

/** Run an approved "create database" request. */
export async function runApprovedDatabase(actor: Actor, approval: ApprovalRow): Promise<DatabaseInfo> {
  if (approval.action !== "supabase.create_database" || !approval.project_id) throw new MagicError("validation", "Wrong kind of approval.");
  const plan = parseCreatePlan(approval.plan);
  const projectId = approval.project_id;
  await getProject(actor, projectId);
  const existing = await dbResource(actor, projectId);
  if (existing) return databaseInfo(existing);
  const { connection } = await supabaseAccessToken(actor.accountId, plan.connection_id);

  const { data, error } = await createAdminClient()
    .from("magic_provider_resources")
    .insert({
      account_id: actor.accountId,
      project_id: projectId,
      connection_id: connection.id,
      provider: "supabase",
      resource_type: "supabase_project",
      external_id: `pending:${plan.project_name}`,
      external_name: plan.project_name,
      status: "creating",
      metadata: {
        organization_slug: plan.organization_slug,
        organization_name: plan.organization_name,
        approval_id: approval.id,
        baseline: plan.baseline,
        steps: {},
      },
    })
    .select(RESOURCE_COLUMNS)
    .single();
  if (error || !data) {
    // Unique index: a concurrent request already started this website's database.
    const raced = await dbResource(actor, projectId);
    if (raced) return databaseInfo(raced);
    throw new MagicError("internal", "Couldn't record the database.");
  }
  // The password can't be read back from Supabase later, so keep it (encrypted) before asking.
  await putCredential(actor.accountId, connection.id, "db_password", generateDbPassword(), null, projectId);
  await createOrAdopt(actor, projectId, data as ResourceRow);
  return (await getProjectDatabase(actor, projectId, { live: true })) ?? databaseInfo(data as ResourceRow);
}

async function createOrAdopt(actor: Actor, projectId: string, row: ResourceRow): Promise<void> {
  const slug = String(row.metadata.organization_slug);
  const name = row.external_name ?? "";
  const { token, connection } = await supabaseAccessToken(actor.accountId, row.connection_id);
  const password = await getCredential(actor.accountId, connection.id, "db_password", projectId);
  try {
    const existing = (await listOrgProjects(token, slug)).find((p) => p.name === name);
    let created: SbProject;
    let adopted = false;
    if (existing) {
      created = existing;
      adopted = true;
    } else {
      if (!password) throw new MagicError("internal", "The database password is missing. Ask for a new database.");
      const res = await supabaseRequest<SbProject>(token, "POST", "/v1/projects", {
        body: { name, organization_slug: slug, db_pass: password.value },
        timeoutMs: 45_000,
      });
      created = res.data;
    }
    const ref = created.ref ?? created.id ?? "";
    if (!REF_RE.test(ref)) throw new MagicError("internal", "Supabase didn't return a project reference.");
    await patchResource(actor, row.id, {
      external_id: ref,
      external_url: `${SUPABASE_DASHBOARD}/project/${ref}`,
      metadata: { ...row.metadata, region: created.region ?? null, provider_status: created.status ?? "COMING_UP", adopted },
    });
    await audit({
      accountId: actor.accountId,
      projectId,
      actorType: actor.via,
      actorUserId: actor.userId,
      action: adopted ? "supabase.project_adopted" : "supabase.project_created",
      summary: `${adopted ? "Linked existing" : "Created"} Supabase project ${name} (${ref})`,
    });
  } catch (e) {
    if (e instanceof ProviderError && e.kind === "quota") {
      // Nothing was created: remove the placeholder so the user can try again after freeing a slot.
      await createAdminClient().from("magic_provider_resources").delete().eq("id", row.id).eq("account_id", actor.accountId).eq("status", "creating");
    }
    toMagicError(e, "Couldn't create the database in Supabase.");
  }
}

async function takeLease(actor: Actor, id: string): Promise<boolean> {
  const nowIso = new Date().toISOString();
  const { data } = await createAdminClient()
    .from("magic_provider_resources")
    .update({ lease_until: new Date(Date.now() + 90_000).toISOString() })
    .eq("id", id)
    .eq("account_id", actor.accountId)
    .or(`lease_until.is.null,lease_until.lt.${nowIso}`)
    .select("id")
    .maybeSingle();
  return !!data;
}

async function releaseLease(actor: Actor, id: string) {
  await createAdminClient().from("magic_provider_resources").update({ lease_until: null }).eq("id", id).eq("account_id", actor.accountId);
}

/**
 * Move a database forward: finish an interrupted create, wait for Supabase,
 * then run each follow-up step that isn't done. Safe to call repeatedly.
 */
export async function advanceDatabase(actor: Actor, projectId: string): Promise<DatabaseInfo | null> {
  if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not change websites.");
  const project = await getProject(actor, projectId);
  let row = await dbResource(actor, projectId);
  if (!row) return null;
  if (!(await takeLease(actor, row.id))) return databaseInfo(row);
  try {
    if (!REF_RE.test(row.external_id)) {
      await createOrAdopt(actor, projectId, row);
      row = (await dbResource(actor, projectId))!;
      if (!REF_RE.test(row.external_id)) return databaseInfo(row);
    }
    const ref = row.external_id;
    const { token } = await supabaseAccessToken(actor.accountId, row.connection_id);

    if (row.status !== "active") {
      let sb: SbProject;
      try {
        sb = (await supabaseRequest<SbProject>(token, "GET", `/v1/projects/${ref}`)).data;
      } catch (e) {
        toMagicError(e, "Couldn't check the database's status.");
      }
      const mapped = mapProjectStatus(sb.status);
      row.metadata = { ...row.metadata, provider_status: sb.status ?? null, region: sb.region ?? row.metadata.region ?? null };
      if (mapped === "error") {
        await patchResource(actor, row.id, { status: "error", metadata: { ...row.metadata, problem: `Supabase reports the project as ${sb.status}. Open it in Supabase to see why.` } });
        return databaseInfo((await dbResource(actor, projectId))!);
      }
      if (mapped !== "ready") {
        await patchResource(actor, row.id, { metadata: row.metadata });
        return databaseInfo({ ...row });
      }
    }

    const steps = { ...stepsOf(row) };
    const meta = { ...row.metadata };
    const at = () => new Date().toISOString();
    const save = async (status?: string) => {
      meta.steps = steps;
      await patchResource(actor, row!.id, { metadata: meta, ...(status ? { status } : {}) });
    };
    const fail = (e: unknown) => (e instanceof MagicError ? e.message : e instanceof ProviderError ? e.message : "failed").slice(0, 300);

    // 1. Address + browser-safe key.
    let publishable = typeof meta.publishable_key === "string" ? (meta.publishable_key as string) : null;
    if (steps.keys?.status !== "done" || !publishable) {
      try {
        const { data } = await supabaseRequest<SbApiKey[]>(token, "GET", `/v1/projects/${ref}/api-keys?reveal=true`);
        publishable = pickPublishableKey(data);
        if (!publishable) throw new MagicError("internal", "Supabase hasn't issued a public key for this project yet.");
        meta.publishable_key = publishable; // public by design: it ships in the website's browser code
        meta.api_url = apiUrlFor(ref);
        steps.keys = { status: "done", at: at() };
      } catch (e) {
        steps.keys = { status: "error", at: at(), message: fail(e) };
        await save();
        return databaseInfo((await dbResource(actor, projectId))!);
      }
      await save();
    }

    // 2. Vercel settings (only the URL and the publishable key).
    let envChanged = false;
    if (steps.vercel_env?.status !== "done") {
      const hosting = await getProjectHosting(actor, projectId);
      if (hosting?.status === "active") {
        try {
          await setProjectEnv(actor, projectId, [
            { key: "NEXT_PUBLIC_SUPABASE_URL", value: apiUrlFor(ref), targets: ["production", "preview", "development"], secret: false, source: "supabase" },
            { key: "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", value: publishable, targets: ["production", "preview", "development"], secret: false, source: "supabase" },
          ]);
          steps.vercel_env = { status: "done", at: at() };
          envChanged = true;
        } catch (e) {
          steps.vercel_env = { status: "error", at: at(), message: fail(e) };
        }
      } else {
        steps.vercel_env = { status: "skipped", at: at(), message: "The website isn't on Vercel yet." };
      }
      await save();
    }

    // 3. Sign-in emails link back to the live website.
    if (project.setup_plan?.features.auth && steps.auth_urls?.status !== "done") {
      const live = await liveOrigin(actor, projectId, project);
      if (live) {
        try {
          await supabaseRequest(token, "PATCH", `/v1/projects/${ref}/config/auth`, { body: { site_url: live, uri_allow_list: `${live}/**` } });
          meta.auth_site_url = live;
          steps.auth_urls = { status: "done", at: at() };
        } catch (e) {
          steps.auth_urls = { status: "error", at: at(), message: fail(e) };
        }
      } else {
        steps.auth_urls = { status: "skipped", at: at(), message: "The website doesn't have a live address yet." };
      }
      await save();
    }

    // 4. Starter tables, exactly as approved.
    if (steps.starter_tables?.status !== "done") {
      const baseline = Array.isArray(meta.baseline) ? (meta.baseline as BaselineMigration[]) : [];
      try {
        const applied = new Set(Array.isArray(meta.applied) ? (meta.applied as string[]) : []);
        for (const m of baseline) {
          if (applied.has(m.name)) continue;
          await supabaseRequest(token, "POST", `/v1/projects/${ref}/database/migrations`, { body: { name: m.name, query: m.sql }, timeoutMs: 60_000 });
          applied.add(m.name);
          meta.applied = [...applied];
          await save();
        }
        steps.starter_tables = baseline.length ? { status: "done", at: at() } : { status: "skipped", at: at(), message: "No starter tables needed." };
      } catch (e) {
        steps.starter_tables = { status: "error", at: at(), message: fail(e) };
      }
      await save();
    }

    // 5. Redeploy so the website picks up new settings.
    if (envChanged) {
      try {
        await deployLatest(actor, projectId);
        steps.redeploy = { status: "done", at: at() };
      } catch (e) {
        steps.redeploy = { status: "error", at: at(), message: fail(e) };
      }
      await save();
    }

    const ready = REQUIRED_STEPS.every((s) => steps[s]?.status === "done" || steps[s]?.status === "skipped");
    if (ready && row.status !== "active") {
      delete meta.problem;
      await save("active");
      await audit({
        accountId: actor.accountId,
        projectId,
        actorType: actor.via,
        actorUserId: actor.userId,
        action: "supabase.database_ready",
        summary: `Database ${row.external_name} is ready`,
      });
    }
    return databaseInfo((await dbResource(actor, projectId))!);
  } finally {
    await releaseLease(actor, row!.id);
  }
}

async function liveOrigin(actor: Actor, projectId: string, project: ProjectRow): Promise<string | null> {
  const raw = project.live_url ?? (await getProjectHosting(actor, projectId))?.liveUrl ?? null;
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" ? u.origin : null;
  } catch {
    return null;
  }
}

// ── Schema + security (read-only) ───────────────────────────────────────────

export type TableInfo = {
  name: string;
  rlsEnabled: boolean;
  columns: { name: string; type: string; nullable: boolean }[];
  policies: { name: string; command: string; roles: string[]; using: string | null; check: string | null }[];
};

export const SCHEMA_SQL = `select c.relname::text as name,
  c.relrowsecurity as rls_enabled,
  coalesce((select json_agg(json_build_object('name', a.attname, 'type', pg_catalog.format_type(a.atttypid, a.atttypmod), 'nullable', not a.attnotnull) order by a.attnum)
    from pg_catalog.pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped), '[]'::json) as columns,
  coalesce((select json_agg(json_build_object('name', p.policyname, 'command', p.cmd, 'roles', p.roles, 'using', p.qual, 'check', p.with_check) order by p.policyname)
    from pg_catalog.pg_policies p where p.schemaname = 'public' and p.tablename = c.relname), '[]'::json) as policies
from pg_catalog.pg_class c
join pg_catalog.pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind in ('r', 'p')
order by c.relname
limit 200`;

export function parseSchemaRows(data: unknown): TableInfo[] {
  const rows = Array.isArray(data) ? data : Array.isArray((data as { result?: unknown })?.result) ? (data as { result: unknown[] }).result : [];
  const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : typeof v === "string" ? (() => { try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; } })() : []);
  const roles = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === "string" ? v.replace(/^\{|\}$/g, "").split(",").filter(Boolean) : []);
  return (rows as Record<string, unknown>[])
    .filter((r) => typeof r?.name === "string")
    .map((r) => ({
      name: String(r.name),
      rlsEnabled: r.rls_enabled === true || r.rls_enabled === "t" || r.rls_enabled === "true",
      columns: arr(r.columns).map((c) => {
        const o = c as Record<string, unknown>;
        return { name: String(o.name), type: String(o.type), nullable: o.nullable === true };
      }),
      policies: arr(r.policies).map((p) => {
        const o = p as Record<string, unknown>;
        return { name: String(o.name), command: String(o.command ?? "ALL"), roles: roles(o.roles), using: o.using == null ? null : String(o.using), check: o.check == null ? null : String(o.check) };
      }),
    }));
}

export type SecurityFinding = { code: string; severity: "high" | "medium" | "info"; table: string; title: string; description: string };

/** Pure: judge row-level security from the schema. */
export function assessSchema(tables: TableInfo[]): SecurityFinding[] {
  const out: SecurityFinding[] = [];
  for (const t of tables) {
    if (!t.rlsEnabled) {
      out.push({
        code: `db.rls_disabled:${t.name}`,
        severity: "high",
        table: t.name,
        title: `Table “${t.name}” has no row-level security`,
        description: `Anyone with your website's public key can read and change every row in ${t.name}. Turn on row-level security and add rules for who may see what.`,
      });
      continue;
    }
    if (!t.policies.length) {
      out.push({
        code: `db.rls_no_policies:${t.name}`,
        severity: "info",
        table: t.name,
        title: `Table “${t.name}” is locked`,
        description: `Row-level security is on but there are no rules, so the website can't read ${t.name} from the browser. That's fine for server-only data.`,
      });
    }
    for (const p of t.policies) {
      const open = (p.using ?? "").trim() === "true" || (p.check ?? "").trim() === "true";
      const toAnon = p.roles.some((r) => r === "anon" || r === "public");
      if (open && toAnon && p.command !== "SELECT") {
        out.push({
          code: `db.open_write:${t.name}:${p.name}`.slice(0, 200),
          severity: "high",
          table: t.name,
          title: `Rule “${p.name}” lets anyone change “${t.name}”`,
          description: `Signed-out visitors can ${p.command === "ALL" ? "read and change" : p.command.toLowerCase()} rows in ${t.name}. Limit it to signed-in users and their own rows.`,
        });
      } else if (open && toAnon) {
        out.push({
          code: `db.open_read:${t.name}:${p.name}`.slice(0, 200),
          severity: "medium",
          table: t.name,
          title: `Everyone can read “${t.name}”`,
          description: `Rule “${p.name}” lets signed-out visitors read every row. Fine for public content; not for anything personal.`,
        });
      }
    }
  }
  return out;
}

async function readyDb(actor: Actor, projectId: string): Promise<{ row: ResourceRow; token: string }> {
  await getProject(actor, projectId);
  const row = await dbResource(actor, projectId);
  if (!row || !REF_RE.test(row.external_id)) throw new MagicError("validation", "This website doesn't have a database yet.");
  if (row.status !== "active") throw new MagicError("validation", "The database is still being set up. Check its progress on the Database page.");
  const { token } = await supabaseAccessToken(actor.accountId, row.connection_id);
  return { row, token };
}

export async function getDatabaseSchema(actor: Actor, projectId: string): Promise<{ ref: string; tables: TableInfo[] }> {
  const { row, token } = await readyDb(actor, projectId);
  try {
    const { data } = await supabaseRequest<unknown>(token, "POST", `/v1/projects/${row.external_id}/database/query/read-only`, { body: { query: SCHEMA_SQL }, retries: 1 });
    return { ref: row.external_id, tables: parseSchemaRows(data) };
  } catch (e) {
    toMagicError(e, "Couldn't read the database's tables.");
  }
}

/** Check row-level security and record findings (resolving ones that are fixed). */
export async function checkDatabaseSecurity(actor: Actor, projectId: string): Promise<{ tables: number; findings: SecurityFinding[] }> {
  const { tables } = await getDatabaseSchema(actor, projectId);
  const findings = assessSchema(tables);
  const admin = createAdminClient();
  const now = new Date().toISOString();
  const sev = { high: "high", medium: "medium", info: "info" } as const;
  const { data: open } = await admin.from("magic_security_findings").select("id, code").eq("account_id", actor.accountId).eq("project_id", projectId).eq("status", "open").like("code", "db.%");
  const current = new Set(findings.map((f) => f.code));
  const stale = (open ?? []).filter((f) => !current.has(f.code as string)).map((f) => f.id as string);
  if (stale.length) await admin.from("magic_security_findings").update({ status: "resolved", resolved_at: now }).in("id", stale).eq("account_id", actor.accountId);
  const known = new Set((open ?? []).map((f) => f.code as string));
  for (const f of findings) {
    if (known.has(f.code)) continue;
    await admin.from("magic_security_findings").insert({ account_id: actor.accountId, project_id: projectId, code: f.code, severity: sev[f.severity], title: f.title.slice(0, 200), description: f.description.slice(0, 1000) });
  }
  return { tables: tables.length, findings };
}

// ── Migrations (approval required) ──────────────────────────────────────────

const MIGRATION_NAME_RE = /^[a-z0-9_]{1,60}$/;
export const MAX_MIGRATION_SQL = 50_000;

export async function requestMigration(
  actor: Actor,
  projectId: string,
  input: { name: string; sql: string; explanation?: string }
): Promise<{ approval: ApprovalRow; review: SqlReview; reused: boolean }> {
  const name = input.name.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60);
  if (!MIGRATION_NAME_RE.test(name)) throw new MagicError("validation", "Give the change a short name, e.g. add_bookings_table.");
  const sql = input.sql.trim();
  if (!sql) throw new MagicError("validation", "There's no SQL to apply.");
  if (sql.length > MAX_MIGRATION_SQL) throw new MagicError("validation", "That change is too large to review in one go. Split it into smaller changes.");
  const { row } = await readyDb(actor, projectId);
  const review = reviewSql(sql);
  if (!review.statements) throw new MagicError("validation", "There's nothing to run in that SQL.");
  const { approval, reused } = await requestApproval(actor, {
    projectId,
    action: "supabase.apply_migration",
    risk: review.destructive ? "high" : "medium",
    summary: `Database change “${name}”${review.destructive ? " (deletes or weakens something)" : ""}`,
    plan: { ref: row.external_id, name, sql, explanation: (input.explanation ?? "").slice(0, 2000), review },
  });
  return { approval, review, reused };
}

export async function runApprovedMigration(actor: Actor, approval: ApprovalRow): Promise<{ name: string; findings: SecurityFinding[] }> {
  if (approval.action !== "supabase.apply_migration" || !approval.project_id) throw new MagicError("validation", "Wrong kind of approval.");
  const plan = approval.plan as { ref?: unknown; name?: unknown; sql?: unknown };
  if (typeof plan.ref !== "string" || typeof plan.name !== "string" || typeof plan.sql !== "string" || !MIGRATION_NAME_RE.test(plan.name)) {
    throw new MagicError("validation", "This approval request is malformed.");
  }
  const { row, token } = await readyDb(actor, approval.project_id);
  if (row.external_id !== plan.ref) throw new MagicError("validation", "The website's database changed since this was approved. Ask for the change again.");
  try {
    await supabaseRequest(token, "POST", `/v1/projects/${row.external_id}/database/migrations`, { body: { name: plan.name, query: plan.sql }, timeoutMs: 60_000 });
  } catch (e) {
    toMagicError(e, "Supabase couldn't apply the change.");
  }
  await audit({
    accountId: actor.accountId,
    projectId: approval.project_id,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "supabase.migration_applied",
    summary: `Applied database change “${plan.name}”`,
    details: { approval_id: approval.id },
  });
  let findings: SecurityFinding[] = [];
  try {
    findings = (await checkDatabaseSecurity(actor, approval.project_id)).findings;
  } catch {
    // The change applied; the follow-up check can be re-run from the Database page.
  }
  return { name: plan.name, findings };
}

/** The browser-safe connection details for a ready database (URL + publishable key), or null. */
export async function databaseClientConfig(actor: Actor, projectId: string): Promise<{ url: string; publishableKey: string; authUrlsDone: boolean } | null> {
  await getProject(actor, projectId);
  const row = await dbResource(actor, projectId);
  if (!row || row.status !== "active" || !REF_RE.test(row.external_id)) return null;
  const key = typeof row.metadata?.publishable_key === "string" ? (row.metadata.publishable_key as string) : null;
  if (!key) return null;
  return { url: apiUrlFor(row.external_id), publishableKey: key, authUrlsDone: stepsOf(row).auth_urls?.status === "done" };
}

// ── Sign-in emails through Resend (Stage 7b) ────────────────────────────────

export const RESEND_SMTP_HOST = "smtp.resend.com";

export type SmtpResult = { status: "done" | "skipped" | "no_database"; message: string };

/**
 * Point the database's sign-in emails (confirmations, password resets) at
 * Resend's SMTP server. Never replaces an SMTP server someone else set up:
 * if the project already uses a different host, it is left alone.
 *
 * Verified against supabase.com/docs (2026-12-12): PATCH
 * /v1/projects/{ref}/config/auth takes smtp_admin_email, smtp_host,
 * smtp_port (string), smtp_user, smtp_pass, smtp_sender_name. Resend's SMTP
 * login is host smtp.resend.com, port 465, user "resend", password = an API key.
 */
export async function configureAuthSmtp(
  actor: Actor,
  projectId: string,
  args: { apiKey: string; fromAddress: string; fromName: string | null }
): Promise<SmtpResult> {
  await getProject(actor, projectId);
  const row = await dbResource(actor, projectId);
  if (!row || row.status !== "active" || !REF_RE.test(row.external_id)) return { status: "no_database", message: "This website has no database, so there are no sign-in emails to set up." };
  const { token } = await supabaseAccessToken(actor.accountId, row.connection_id);
  const ref = row.external_id;
  try {
    const { data } = await supabaseRequest<{ smtp_host?: string | null }>(token, "GET", `/v1/projects/${ref}/config/auth`);
    const current = (data?.smtp_host ?? "").trim().toLowerCase();
    if (current && current !== RESEND_SMTP_HOST) {
      return { status: "skipped", message: `The database already sends sign-in emails through ${current.slice(0, 80)}. Magic left it as it is.` };
    }
    await supabaseRequest(token, "PATCH", `/v1/projects/${ref}/config/auth`, {
      body: {
        smtp_admin_email: args.fromAddress,
        smtp_host: RESEND_SMTP_HOST,
        smtp_port: "465",
        smtp_user: "resend",
        smtp_pass: args.apiKey,
        smtp_sender_name: args.fromName ?? undefined,
      },
    });
  } catch (e) {
    toMagicError(e, "Couldn't update the database's sign-in email settings.");
  }
  return { status: "done", message: "Sign-in emails (confirmations and password resets) now go through Resend." };
}

// ── Stage 8a: database health + waking a paused database (approval) ─────────
//
// GET /v1/projects/{ref} (status), GET /v1/projects/{ref}/health?services=…
// (per-service COMING_UP / ACTIVE_HEALTHY / UNHEALTHY) and the database size
// through the read-only query endpoint. Restore = POST /v1/projects/{ref}/restore,
// only after a person approves it.

export type ServiceHealth = { name: string; status: "COMING_UP" | "ACTIVE_HEALTHY" | "UNHEALTHY" | "UNKNOWN"; error: string | null };

export type DatabaseHealth = {
  ref: string;
  name: string;
  providerStatus: string | null;
  state: ReturnType<typeof mapProjectStatus>;
  services: ServiceHealth[];
  sizeBytes: number | null;
  dashboardUrl: string;
  checkedAt: string;
};

export const HEALTH_SERVICES = ["db", "auth", "rest", "storage"] as const;
export const DB_SIZE_SQL = "select pg_database_size(current_database())::bigint as bytes";

export function parseServiceHealth(data: unknown): ServiceHealth[] {
  if (!Array.isArray(data)) return [];
  return data
    .filter((s): s is Record<string, unknown> => !!s && typeof s === "object" && typeof (s as Record<string, unknown>).name === "string")
    .map((s) => ({
      name: String(s.name),
      status: s.status === "COMING_UP" || s.status === "ACTIVE_HEALTHY" || s.status === "UNHEALTHY" ? s.status : "UNKNOWN",
      error: typeof s.error === "string" && s.error ? redactString(s.error).slice(0, 200) : null,
    }));
}

export function parseDbSize(data: unknown): number | null {
  const row = Array.isArray(data) ? (data[0] as Record<string, unknown> | undefined) : null;
  const n = row ? Number(row.bytes) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Live health of the website's database. Null when it has none yet. */
export async function getDatabaseHealth(actor: Actor, projectId: string): Promise<DatabaseHealth | null> {
  await getProject(actor, projectId);
  const row = await dbResource(actor, projectId);
  if (!row || !REF_RE.test(row.external_id)) return null;
  const ref = row.external_id;
  const { token } = await supabaseAccessToken(actor.accountId, row.connection_id);
  let providerStatus: string | null = null;
  try {
    const { data } = await supabaseRequest<{ status?: string }>(token, "GET", `/v1/projects/${ref}`);
    providerStatus = typeof data?.status === "string" ? data.status : null;
  } catch (e) {
    toMagicError(e, "Couldn't read the database's status from Supabase.");
  }
  const state = mapProjectStatus(providerStatus);
  let services: ServiceHealth[] = [];
  let sizeBytes: number | null = null;
  if (state === "ready" || providerStatus === "ACTIVE_UNHEALTHY") {
    const [h, size] = await Promise.all([
      supabaseRequest<unknown>(token, "GET", `/v1/projects/${ref}/health?services=${HEALTH_SERVICES.join(",")}&timeout_ms=5000`, { retries: 1 }).catch(() => null),
      supabaseRequest<unknown>(token, "POST", `/v1/projects/${ref}/database/query/read-only`, { body: { query: DB_SIZE_SQL }, retries: 1 }).catch(() => null),
    ]);
    services = h ? parseServiceHealth(h.data) : [];
    sizeBytes = size ? parseDbSize(size.data) : null;
  }
  if (providerStatus && providerStatus !== row.metadata?.provider_status) {
    await patchResource(actor, row.id, { metadata: { ...row.metadata, provider_status: providerStatus } });
  }
  return { ref, name: row.external_name ?? "database", providerStatus, state, services, sizeBytes, dashboardUrl: `${SUPABASE_DASHBOARD}/project/${ref}`, checkedAt: new Date().toISOString() };
}

/** Ask for approval to restore (un-pause) the website's paused Supabase project. */
export async function requestDatabaseRestore(actor: Actor, projectId: string): Promise<{ approval: ApprovalRow; reused: boolean }> {
  if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not change websites.");
  const health = await getDatabaseHealth(actor, projectId);
  if (!health) throw new MagicError("validation", "This website doesn't have a database yet.");
  if (health.state !== "paused") throw new MagicError("validation", "The database isn't paused, so there's nothing to wake up.");
  const row = await dbResource(actor, projectId);
  return requestApproval(actor, {
    projectId,
    action: "supabase.restore_project",
    risk: "medium",
    summary: `Wake the paused database ${health.name}`,
    plan: {
      ref: health.ref,
      name: health.name,
      connection_id: row?.connection_id ?? null,
      steps: [`Ask Supabase to restore the paused project ${health.name}. Your tables and data are kept.`, "It usually takes a few minutes to come back. Magic checks it on the Health page."],
      cost_notes: [
        "Restoring a free project doesn't add a charge by itself, but it counts towards your organization's two active free projects again. If you're at the limit, Supabase refuses until you pause another.",
        "On a paid organization, an active project is billed by Supabase as usual.",
      ],
    },
  });
}

/** Run an approved restore exactly as approved. */
export async function runApprovedRestore(actor: Actor, approval: ApprovalRow): Promise<{ ref: string; status: string }> {
  if (!approval.project_id) throw new MagicError("validation", "This approval isn't linked to a website.");
  const ref = typeof approval.plan.ref === "string" && REF_RE.test(approval.plan.ref) ? approval.plan.ref : null;
  const row = await dbResource(actor, approval.project_id);
  if (!ref || !row || row.external_id !== ref) throw new MagicError("validation", "The website's database changed since this was requested. Nothing was changed; ask again.");
  const { token } = await supabaseAccessToken(actor.accountId, row.connection_id);
  try {
    await supabaseRequest(token, "POST", `/v1/projects/${ref}/restore`);
  } catch (e) {
    if (e instanceof SupabaseApiError && e.status === 402) {
      throw new MagicError("limit_reached", "Supabase won't restore this project on your organization's current plan (often the two-active-free-projects limit). Pause or delete a project you don't need, or upgrade, then ask again.");
    }
    toMagicError(e, "Couldn't ask Supabase to restore the database.");
  }
  await patchResource(actor, row.id, { metadata: { ...row.metadata, provider_status: "RESTORING" } });
  await audit({
    accountId: actor.accountId,
    projectId: approval.project_id,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "supabase.restore_project",
    summary: `Asked Supabase to wake the paused database ${row.external_name ?? ref}`,
    details: { ref, approval_id: approval.id },
  });
  return { ref, status: "restoring" };
}

/**
 * The website's active database, with a token for its Supabase connection.
 * Server-only: the token never leaves lib/magic/server.
 */
export async function databaseAccess(actor: Actor, projectId: string): Promise<{ ref: string; name: string; token: string; organizationSlug: string | null; dashboardUrl: string } | null> {
  await getProject(actor, projectId);
  const row = await dbResource(actor, projectId);
  if (!row || row.status !== "active" || !REF_RE.test(row.external_id)) return null;
  const { token } = await supabaseAccessToken(actor.accountId, row.connection_id);
  const slug = typeof row.metadata?.organization_slug === "string" ? (row.metadata.organization_slug as string) : null;
  return { ref: row.external_id, name: row.external_name ?? "database", token, organizationSlug: slug, dashboardUrl: `${SUPABASE_DASHBOARD}/project/${row.external_id}` };
}

/** The Supabase organization's plan (free, pro, team, enterprise, …), or null if unknown. */
export async function organizationPlan(token: string, slug: string | null): Promise<string | null> {
  if (!slug || !/^[A-Za-z0-9_-]{1,64}$/.test(slug)) return null;
  try {
    return await orgPlan(token, slug);
  } catch {
    return null;
  }
}
