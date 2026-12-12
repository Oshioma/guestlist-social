// Vercel service for Magic Setup (Stage 4).
//
// Magic acts through a Vercel Integration installation (icfg_…) the customer
// added to their own personal account or team. API calls use 1-hour tokens
// minted with client_credentials, cached encrypted in magic_credentials.
//
// What it does: create the website's Vercel project linked to its GitHub
// repository, deploy, follow deployments (webhooks + refresh on read), read
// build logs (redacted), record the live *.vercel.app address (domain
// workflow A), and manage environment variables by name.
//
// Idempotency: the project is recorded as `creating` BEFORE Vercel is asked
// to create it, and an existing Vercel project already linked to the same
// repository is adopted rather than duplicated.

import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { vercelConfig, VERCEL_GITHUB_APP_INSTALL_URL } from "../providers/vercel/config";
import { vercelRequest, VercelApiError } from "../providers/vercel/api";
import { mintShortLivedToken, vercelInstallUrl, VercelOAuthError, type VercelInstallation } from "../providers/vercel/oauth";
import { ProviderError } from "../providers/types";
import { redactString } from "../redact";
import { putCredential, getCredential, deleteCredentials } from "./credentials";
import { audit } from "./audit";
import { MagicError, getProject, type Actor, type ProjectRow } from "./projects";

// ── Types ───────────────────────────────────────────────────────────────────

export type VercelConnection = {
  id: string;
  account_id: string;
  status: string;
  external_account_id: string; // icfg_…
  external_account_name: string | null;
  metadata: { team_id?: string | null; team_slug?: string | null; username?: string | null; kind?: "team" | "personal" };
  last_error: string | null;
};

export type DeploymentState = "queued" | "building" | "ready" | "error" | "canceled";

export type DeploymentInfo = {
  id: string;
  url: string | null;
  state: DeploymentState;
  target: "production" | "preview" | null;
  gitRef: string | null;
  gitSha: string | null;
  commitMessage: string | null;
  createdAt: string | null;
  error: string | null;
  inspectorUrl: string | null;
};

export type HostingInfo = {
  projectId: string;
  name: string;
  dashboardUrl: string | null;
  liveUrl: string | null;
  status: string;
  accountName: string | null;
  problem: string | null;
  deployments?: DeploymentInfo[];
};

type GhResource = { external_id: string; external_name: string | null; status: string; metadata: Record<string, unknown> };
type ResourceRow = { id: string; connection_id: string | null; external_id: string; external_name: string | null; external_url: string | null; status: string; metadata: Record<string, unknown> };

type VProject = { id: string; name: string; link?: { type?: string; repoId?: number | string; repo?: string; org?: string; productionBranch?: string } | null; targets?: { production?: { alias?: string[] } } };
type VDeployment = {
  uid?: string;
  id?: string;
  url?: string | null;
  state?: string;
  readyState?: string;
  target?: string | null;
  created?: number;
  createdAt?: number;
  alias?: string[];
  inspectorUrl?: string | null;
  errorMessage?: string | null;
  meta?: Record<string, string | undefined>;
};

const NAME_RE = /^[a-z0-9]([a-z0-9._-]{0,98}[a-z0-9])?$/;

export function vercelAvailable(): boolean {
  return vercelConfig() !== null;
}

export function vercelConnectUrl(): string | null {
  return vercelAvailable() ? "/api/magic/oauth/vercel/start" : null;
}

function toMagicError(e: unknown, fallback: string): never {
  if (e instanceof MagicError) throw e;
  if (e instanceof ProviderError) {
    const msg: Record<string, string> = {
      unauthorised: "Magic's access to Vercel has stopped working. Reconnect Vercel on the Connections page.",
      forbidden: "Magic Setup doesn't have permission for that on Vercel. Check the integration's access in Vercel → Settings → Integrations.",
      not_found: "Vercel couldn't find that project, or Magic Setup can't see it.",
      rate_limited: "Vercel is asking Magic to slow down. Try again in a few minutes.",
      unavailable: "Vercel isn't responding right now. Try again shortly.",
      quota: "Your Vercel plan's limit was reached. Check your Vercel account.",
    };
    throw new MagicError(e.kind === "validation" || e.kind === "conflict" ? "validation" : "internal", msg[e.kind] ?? `${fallback} ${e.message}`);
  }
  throw new MagicError("internal", fallback);
}

// ── Connections + tokens ────────────────────────────────────────────────────

const CONN_COLUMNS = "id, account_id, status, external_account_id, external_account_name, metadata, last_error";

export async function listVercelConnections(accountId: string): Promise<VercelConnection[]> {
  const admin = createAdminClient();
  const { data } = await admin
    .from("magic_provider_connections")
    .select(CONN_COLUMNS)
    .eq("account_id", accountId)
    .eq("provider", "vercel")
    .in("status", ["connected", "expired", "error"])
    .order("connected_at", { ascending: false, nullsFirst: false });
  return (data ?? []) as VercelConnection[];
}

async function getVercelConnection(accountId: string, connectionId?: string | null): Promise<VercelConnection | null> {
  const all = await listVercelConnections(accountId);
  if (connectionId) return all.find((c) => c.id === connectionId) ?? null;
  return all.find((c) => c.status === "connected") ?? all[0] ?? null;
}

/**
 * After the install callback: record the installation for this Magic account.
 * Refuses an installation that's already bound to a different Magic account.
 */
export async function saveVercelInstallation(input: { accountId: string; userId: string; installation: VercelInstallation }): Promise<{ connectionId: string; name: string }> {
  const { installation } = input;
  // Read the account / team name with the install-time token, then discard it.
  let name = "Vercel";
  let teamSlug: string | null = null;
  let username: string | null = null;
  try {
    if (installation.teamId) {
      const { data } = await vercelRequest<{ name?: string; slug?: string }>(installation.accessToken, "GET", `/v2/teams/${encodeURIComponent(installation.teamId)}`, { teamId: installation.teamId });
      name = data.name || data.slug || "Vercel team";
      teamSlug = data.slug ?? null;
    } else {
      const { data } = await vercelRequest<{ user?: { username?: string; name?: string } }>(installation.accessToken, "GET", "/v2/user");
      username = data.user?.username ?? null;
      name = data.user?.name || data.user?.username || "Vercel";
    }
  } catch {
    // The name is cosmetic; the installation is still valid.
  }

  const admin = createAdminClient();
  const { data: taken } = await admin
    .from("magic_provider_connections")
    .select("id, account_id")
    .eq("provider", "vercel")
    .eq("external_account_id", installation.installationId)
    .in("status", ["connected", "expired", "error"])
    .maybeSingle();
  if (taken && taken.account_id !== input.accountId) {
    throw new MagicError("validation", "That Vercel installation is already connected to another Magic workspace.");
  }

  const now = new Date().toISOString();
  const fields = {
    status: "connected",
    external_account_name: name.slice(0, 120),
    connected_by: input.userId,
    connected_at: now,
    last_verified_at: now,
    last_error: null,
    revoked_at: null,
    metadata: { team_id: installation.teamId, team_slug: teamSlug, username, kind: installation.teamId ? "team" : "personal" },
  };
  let connectionId: string;
  const { data: existing } = await admin
    .from("magic_provider_connections")
    .select("id")
    .eq("account_id", input.accountId)
    .eq("provider", "vercel")
    .eq("external_account_id", installation.installationId)
    .maybeSingle();
  if (existing) {
    connectionId = existing.id as string;
    const { error } = await admin.from("magic_provider_connections").update(fields).eq("id", connectionId);
    if (error) throw new MagicError("internal", "Couldn't save the Vercel connection.");
  } else {
    const { data, error } = await admin
      .from("magic_provider_connections")
      .insert({ ...fields, account_id: input.accountId, provider: "vercel", external_account_id: installation.installationId })
      .select("id")
      .single();
    if (error || !data) throw new MagicError("internal", "Couldn't save the Vercel connection.");
    connectionId = data.id as string;
  }
  // Old cached tokens (from a previous install of the same configuration) are stale.
  await deleteCredentials(input.accountId, connectionId);
  await audit({
    accountId: input.accountId,
    actorType: "user",
    actorUserId: input.userId,
    action: "vercel.connected",
    summary: `Connected Vercel (${name})`,
  });
  return { connectionId, name };
}

/** A 1-hour token for the connection, minted on demand and cached encrypted. */
export async function vercelAccessToken(accountId: string, connectionId?: string | null): Promise<{ token: string; teamId: string | null; connection: VercelConnection }> {
  const cfg = vercelConfig();
  if (!cfg) throw new MagicError("validation", "Vercel isn't switched on in Magic Setup yet.");
  const connection = await getVercelConnection(accountId, connectionId);
  if (!connection || connection.status !== "connected") {
    throw new MagicError("validation", "Vercel isn't connected. Connect it on the Connections page first.");
  }
  const teamId = connection.metadata?.team_id ?? null;
  const cached = await getCredential(accountId, connection.id, "access_token");
  if (cached && cached.expiresAt && cached.expiresAt.getTime() - Date.now() > 5 * 60_000) {
    return { token: cached.value, teamId, connection };
  }
  try {
    const t = await mintShortLivedToken(cfg, connection.external_account_id);
    await putCredential(accountId, connection.id, "access_token", t.accessToken, t.expiresAt);
    return { token: t.accessToken, teamId, connection };
  } catch (e) {
    if (e instanceof VercelOAuthError && e.code !== "unavailable" && e.code !== "rate_limit_exceeded" && !e.code.startsWith("http_5")) {
      await markConnection(connection.id, "expired", "Vercel no longer accepts Magic's installation. It may have been removed. Please reconnect.");
      throw new MagicError("validation", "Magic's access to Vercel has stopped working. Reconnect Vercel on the Connections page.");
    }
    throw new MagicError("internal", "Couldn't reach Vercel right now. Try again shortly.");
  }
}

async function markConnection(id: string, status: "expired" | "revoked" | "error", error: string | null) {
  await createAdminClient()
    .from("magic_provider_connections")
    .update({ status, last_error: error, ...(status === "revoked" ? { revoked_at: new Date().toISOString() } : {}) })
    .eq("id", id);
}

/**
 * Stop Magic using a Vercel installation. Deletes Magic's cached token. It
 * deliberately does NOT uninstall the integration from Vercel: the website,
 * project and its settings stay exactly as they are.
 */
export async function disconnectVercel(accountId: string, userId: string, connectionId: string): Promise<boolean> {
  const connection = await getVercelConnection(accountId, connectionId);
  if (!connection) return false;
  await deleteCredentials(accountId, connection.id);
  await markConnection(connection.id, "revoked", null);
  await audit({
    accountId,
    actorType: "user",
    actorUserId: userId,
    action: "vercel.disconnected",
    summary: `Disconnected Vercel (${connection.external_account_name ?? "account"}). Your websites keep running.`,
  });
  return true;
}

export function vercelInstallLink(): string | null {
  const cfg = vercelConfig();
  return cfg ? vercelInstallUrl(cfg) : null;
}

// ── Helpers ─────────────────────────────────────────────────────────────────

const STATE_MAP: Record<string, DeploymentState> = {
  QUEUED: "queued",
  INITIALIZING: "building",
  BLOCKED: "queued",
  BUILDING: "building",
  READY: "ready",
  ERROR: "error",
  CANCELED: "canceled",
};

export function mapDeploymentState(raw: string | null | undefined): DeploymentState {
  return STATE_MAP[String(raw ?? "").toUpperCase()] ?? "queued";
}

/** The best public production address among a deployment/project's aliases. */
export function pickLiveAlias(aliases: string[] | null | undefined): string | null {
  const clean = (aliases ?? []).filter((a) => typeof a === "string" && /^[a-z0-9.-]+$/i.test(a));
  if (!clean.length) return null;
  const custom = clean.filter((a) => !a.endsWith(".vercel.app"));
  const pool = custom.length ? custom : clean;
  return [...pool].sort((a, b) => a.length - b.length)[0];
}

export function vercelProjectName(raw: string): string {
  const n = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{3,}/g, "--")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 90)
    .replace(/[-._]+$/g, "");
  return NAME_RE.test(n) ? n : "my-website";
}

async function githubRepo(actor: Actor, projectId: string): Promise<GhResource | null> {
  const { data } = await createAdminClient()
    .from("magic_provider_resources")
    .select("external_id, external_name, status, metadata")
    .eq("account_id", actor.accountId)
    .eq("project_id", projectId)
    .eq("provider", "github")
    .eq("resource_type", "repository")
    .eq("status", "active")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return (data as GhResource | null) ?? null;
}

async function hostingResource(actor: Actor, projectId: string): Promise<ResourceRow | null> {
  const { data } = await createAdminClient()
    .from("magic_provider_resources")
    .select("id, connection_id, external_id, external_name, external_url, status, metadata")
    .eq("account_id", actor.accountId)
    .eq("project_id", projectId)
    .eq("provider", "vercel")
    .eq("resource_type", "project")
    .in("status", ["creating", "active", "error"])
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return (data as ResourceRow | null) ?? null;
}

function dashboardUrl(conn: VercelConnection | null, name: string): string | null {
  const scope = conn?.metadata?.team_slug ?? conn?.metadata?.username;
  return scope ? `https://vercel.com/${encodeURIComponent(scope)}/${encodeURIComponent(name)}` : null;
}

function deploymentFromApi(d: VDeployment): DeploymentInfo {
  const id = String(d.uid ?? d.id ?? "");
  const created = d.created ?? d.createdAt;
  return {
    id,
    url: d.url ? `https://${d.url}` : null,
    state: mapDeploymentState(d.readyState ?? d.state),
    target: d.target === "production" ? "production" : "preview",
    gitRef: d.meta?.githubCommitRef ?? null,
    gitSha: d.meta?.githubCommitSha ?? null,
    commitMessage: d.meta?.githubCommitMessage ? d.meta.githubCommitMessage.split("\n")[0].slice(0, 200) : null,
    createdAt: created ? new Date(created).toISOString() : null,
    error: d.errorMessage ? redactString(d.errorMessage).slice(0, 300) : null,
    inspectorUrl: d.inspectorUrl && /^https:\/\/vercel\.com\//.test(d.inspectorUrl) ? d.inspectorUrl : null,
  };
}

async function recordDeployment(actor: Actor, projectId: string, connectionId: string, d: DeploymentInfo) {
  if (!/^dpl_[A-Za-z0-9]+$/.test(d.id)) return;
  await createAdminClient()
    .from("magic_deployments")
    .upsert(
      {
        account_id: actor.accountId,
        project_id: projectId,
        provider: "vercel",
        provider_deployment_id: d.id,
        url: d.url,
        state: d.state,
        target: d.target,
        git_ref: d.gitRef,
        git_sha: d.gitSha,
        commit_message: d.commitMessage,
        created_at_provider: d.createdAt,
        ready_at: d.state === "ready" ? new Date().toISOString() : null,
        error_message: d.error,
        inspector_url: d.inspectorUrl,
        connection_id: connectionId,
      },
      { onConflict: "provider,provider_deployment_id" }
    );
}

async function setLiveUrl(actor: Actor, project: ProjectRow, alias: string | null) {
  if (!alias) return;
  const liveUrl = `https://${alias}`;
  const needsMore = (project.setup_plan?.services ?? []).some((s) => (s.provider === "supabase" || s.provider === "resend") && s.necessity === "required");
  const status =
    project.status === "planned" || project.status === "provisioning" || project.status === "onboarding"
      ? needsMore
        ? "provisioning"
        : "active"
      : project.status;
  if (project.live_url === liveUrl && project.status === status) return;
  await createAdminClient()
    .from("magic_projects")
    .update({ live_url: liveUrl, status, domain_workflow: project.domain_workflow ?? "vercel_url" })
    .eq("id", project.id)
    .eq("account_id", actor.accountId);
  if (!project.live_url) {
    await audit({
      accountId: actor.accountId,
      projectId: project.id,
      actorType: "system",
      action: "vercel.live",
      summary: `${project.name} is live at ${liveUrl}`,
    });
  }
}

// ── Hosting project ─────────────────────────────────────────────────────────

/**
 * Create the website's Vercel project, linked to its GitHub repository, and
 * start the first production deployment. Safe to retry.
 *
 * Needs Vercel's own GitHub App on the repository's owner. Magic can't install
 * that for the customer; if it's missing this fails with a link to install it.
 */
export async function createHostingProject(actor: Actor, projectId: string, opts: { connectionId?: string | null } = {}): Promise<HostingInfo & { created: boolean }> {
  if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not change websites.");
  const project = await getProject(actor, projectId);
  const repo = await githubRepo(actor, projectId);
  if (!repo || !repo.external_name) throw new MagicError("validation", "Create the website's GitHub repository first. Vercel publishes the website from it.");

  const existing = await hostingResource(actor, projectId);
  if (existing?.status === "active") {
    const conn = await getVercelConnection(actor.accountId, existing.connection_id);
    return { ...hostingInfo(existing, conn, project), created: false };
  }

  const { token, teamId, connection } = await vercelAccessToken(actor.accountId, opts.connectionId ?? existing?.connection_id);
  const admin = createAdminClient();
  try {
    const base = vercelProjectName(String(repo.metadata.name ?? repo.external_name.split("/")[1] ?? project.slug));
    const repoId = String(repo.external_id);

    // 1. Record intent (crash-safe).
    let rowId = existing?.id;
    if (!rowId) {
      const { data, error } = await admin
        .from("magic_provider_resources")
        .insert({
          account_id: actor.accountId,
          project_id: projectId,
          connection_id: connection.id,
          provider: "vercel",
          resource_type: "project",
          external_id: `pending:${base}`,
          external_name: base,
          status: "creating",
          metadata: { team_id: teamId },
        })
        .select("id")
        .single();
      if (error || !data) throw new MagicError("internal", "Couldn't record the Vercel project.");
      rowId = data.id as string;
    }

    // 2. Adopt a project already linked to this repo, or pick a free name.
    let vp: VProject | null = null;
    let name = base;
    for (let i = 0; i < 4 && !vp; i++) {
      const probe = await vercelRequest<VProject>(token, "GET", `/v9/projects/${encodeURIComponent(name)}`, { teamId, allow: [404] });
      if (probe.status === 404) break;
      if (String(probe.data.link?.repoId ?? "") === repoId) vp = probe.data;
      else name = `${base.slice(0, 80)}-${Math.random().toString(36).slice(2, 6)}`;
    }

    let created = false;
    if (!vp) {
      try {
        const res = await vercelRequest<VProject>(token, "POST", "/v11/projects", {
          teamId,
          body: { name, framework: "nextjs", gitRepository: { type: "github", repo: repo.external_name } },
        });
        vp = res.data;
        created = true;
      } catch (e) {
        if (e instanceof VercelApiError && (e.kind === "validation" || e.kind === "forbidden" || e.kind === "not_found") && /git|repo/i.test(`${e.code ?? ""} ${e.message}`)) {
          await admin.from("magic_provider_resources").delete().eq("id", rowId).eq("status", "creating");
          throw new MagicError(
            "validation",
            `Vercel can't see the repository ${repo.external_name} yet. One step only you can do: install Vercel's GitHub app on “${String(repo.metadata.owner ?? repo.external_name.split("/")[0])}” and give it access to this repository (${VERCEL_GITHUB_APP_INSTALL_URL}), then try again.`
          );
        }
        throw e;
      }
    }

    await admin
      .from("magic_provider_resources")
      .update({
        external_id: vp.id,
        external_name: vp.name,
        external_url: dashboardUrl(connection, vp.name),
        connection_id: connection.id,
        status: "active",
        metadata: { team_id: teamId, repo_id: repoId, repo: repo.external_name, framework: "nextjs" },
      })
      .eq("id", rowId)
      .eq("account_id", actor.accountId);
    if (created) {
      await audit({
        accountId: actor.accountId,
        projectId,
        actorType: actor.via,
        actorUserId: actor.userId,
        action: "vercel.project_created",
        summary: `Created Vercel project ${vp.name}, linked to ${repo.external_name}`,
      });
    }

    // 3. First production deployment (unless Vercel already started one).
    await new Promise((r) => setTimeout(r, created ? 2500 : 0));
    const list = await vercelRequest<{ deployments: VDeployment[] }>(token, "GET", `/v6/deployments?projectId=${encodeURIComponent(vp.id)}&limit=5`, { teamId });
    if (!(list.data.deployments ?? []).length) {
      await startDeployment(actor, projectId, { token, teamId, connection, vercelProjectId: vp.id, name: vp.name, repoId, ref: String(repo.metadata.default_branch ?? "main") });
    } else {
      for (const d of list.data.deployments) await recordDeployment(actor, projectId, connection.id, deploymentFromApi(d));
    }

    await recordHostingInContext(actor, projectId, vp.name, dashboardUrl(connection, vp.name));
    const row = await hostingResource(actor, projectId);
    return { ...hostingInfo(row!, connection, project), created };
  } catch (e) {
    toMagicError(e, "Couldn't set up hosting on Vercel.");
  }
}

async function startDeployment(
  actor: Actor,
  projectId: string,
  a: { token: string; teamId: string | null; connection: VercelConnection; vercelProjectId: string; name: string; repoId: string; ref: string }
): Promise<DeploymentInfo> {
  const { data } = await vercelRequest<VDeployment>(a.token, "POST", "/v13/deployments", {
    teamId: a.teamId,
    body: { name: a.name, project: a.vercelProjectId, target: "production", gitSource: { type: "github", repoId: a.repoId, ref: a.ref } },
  });
  const d = deploymentFromApi(data);
  await recordDeployment(actor, projectId, a.connection.id, d);
  await audit({
    accountId: actor.accountId,
    projectId,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "vercel.deploy_started",
    summary: `Started publishing the latest code (${a.ref}) to the live website`,
    details: { deployment: d.id },
  });
  return d;
}

/** Publish the latest commit on the repository's main branch to production. */
export async function deployLatest(actor: Actor, projectId: string): Promise<DeploymentInfo> {
  if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not change websites.");
  await getProject(actor, projectId);
  const row = await hostingResource(actor, projectId);
  if (!row || row.status !== "active") throw new MagicError("validation", "This website isn't on Vercel yet. Set up hosting first.");
  const repo = await githubRepo(actor, projectId);
  if (!repo) throw new MagicError("validation", "This website has no GitHub repository in Magic.");
  // Don't stack deployments: if one is already in progress, return it.
  const { data: busy } = await createAdminClient()
    .from("magic_deployments")
    .select("provider_deployment_id")
    .eq("account_id", actor.accountId)
    .eq("project_id", projectId)
    .in("state", ["queued", "building"])
    .gt("created_at", new Date(Date.now() - 30 * 60_000).toISOString())
    .limit(1)
    .maybeSingle();
  const { token, teamId, connection } = await vercelAccessToken(actor.accountId, row.connection_id);
  try {
    if (busy) {
      const { data } = await vercelRequest<VDeployment>(token, "GET", `/v13/deployments/${encodeURIComponent(String(busy.provider_deployment_id))}`, { teamId });
      const d = deploymentFromApi(data);
      await recordDeployment(actor, projectId, connection.id, d);
      if (d.state === "queued" || d.state === "building") return d;
    }
    return await startDeployment(actor, projectId, {
      token,
      teamId,
      connection,
      vercelProjectId: row.external_id,
      name: row.external_name ?? row.external_id,
      repoId: String(repo.external_id),
      ref: String(repo.metadata.default_branch ?? "main"),
    });
  } catch (e) {
    toMagicError(e, "Couldn't start a deployment.");
  }
}

function hostingInfo(row: ResourceRow, conn: VercelConnection | null, project: ProjectRow): HostingInfo {
  return {
    projectId: row.external_id,
    name: row.external_name ?? row.external_id,
    dashboardUrl: row.external_url,
    liveUrl: project.live_url,
    status: row.status,
    accountName: conn?.external_account_name ?? null,
    problem: typeof row.metadata.problem === "string" ? row.metadata.problem : null,
  };
}

/**
 * The website's hosting. With `live`, also pulls the latest deployments from
 * Vercel (so history stays right even if a webhook was missed) and records
 * the live address once production is ready.
 */
export async function getProjectHosting(actor: Actor, projectId: string, opts: { live?: boolean } = {}): Promise<HostingInfo | null> {
  const project = await getProject(actor, projectId);
  const row = await hostingResource(actor, projectId);
  if (!row) return null;
  const conn = await getVercelConnection(actor.accountId, row.connection_id);
  const info = hostingInfo(row, conn, project);
  if (!opts.live || row.status !== "active") return info;
  try {
    const { token, teamId, connection } = await vercelAccessToken(actor.accountId, row.connection_id);
    const list = await vercelRequest<{ deployments: VDeployment[] }>(token, "GET", `/v6/deployments?projectId=${encodeURIComponent(row.external_id)}&limit=10`, { teamId, allow: [404] });
    if (list.status === 404) return { ...info, problem: "Vercel no longer has this project. It may have been deleted." };
    const deployments = (list.data.deployments ?? []).map(deploymentFromApi);
    for (const d of deployments) await recordDeployment(actor, projectId, connection.id, d);
    if (deployments.some((d) => d.target === "production" && d.state === "ready")) {
      const p = await vercelRequest<VProject>(token, "GET", `/v9/projects/${encodeURIComponent(row.external_id)}`, { teamId });
      const alias = pickLiveAlias(p.data.targets?.production?.alias);
      await setLiveUrl(actor, project, alias);
      if (alias) info.liveUrl = `https://${alias}`;
    }
    return { ...info, deployments };
  } catch {
    return info;
  }
}

/** Recorded deployments (no provider call). */
export async function listDeployments(actor: Actor, projectId: string, limit = 10): Promise<DeploymentInfo[]> {
  await getProject(actor, projectId);
  const { data } = await createAdminClient()
    .from("magic_deployments")
    .select("provider_deployment_id, url, state, target, git_ref, git_sha, commit_message, created_at_provider, created_at, error_message, inspector_url")
    .eq("account_id", actor.accountId)
    .eq("project_id", projectId)
    .order("created_at", { ascending: false })
    .limit(limit);
  return (data ?? []).map((r) => ({
    id: String(r.provider_deployment_id),
    url: r.url as string | null,
    state: r.state as DeploymentState,
    target: r.target as "production" | "preview" | null,
    gitRef: r.git_ref as string | null,
    gitSha: r.git_sha as string | null,
    commitMessage: r.commit_message as string | null,
    createdAt: (r.created_at_provider ?? r.created_at) as string | null,
    error: r.error_message as string | null,
    inspectorUrl: r.inspector_url as string | null,
  }));
}

/** Build log lines for a deployment of this project, secrets redacted, last 200 lines. */
export async function getBuildLogs(actor: Actor, projectId: string, deploymentId?: string): Promise<{ deploymentId: string; state: DeploymentState; lines: string[] }> {
  await getProject(actor, projectId);
  const row = await hostingResource(actor, projectId);
  if (!row || row.status !== "active") throw new MagicError("validation", "This website isn't on Vercel yet.");
  let id = deploymentId;
  if (id) {
    // Only deployments Magic has recorded for THIS project.
    const { data } = await createAdminClient()
      .from("magic_deployments")
      .select("provider_deployment_id")
      .eq("account_id", actor.accountId)
      .eq("project_id", projectId)
      .eq("provider_deployment_id", id)
      .maybeSingle();
    if (!data) throw new MagicError("not_found", "Deployment not found.");
  } else {
    const [latest] = await listDeployments(actor, projectId, 1);
    if (!latest) throw new MagicError("not_found", "This website hasn't been deployed yet.");
    id = latest.id;
  }
  const { token, teamId } = await vercelAccessToken(actor.accountId, row.connection_id);
  try {
    const [dep, events] = await Promise.all([
      vercelRequest<VDeployment>(token, "GET", `/v13/deployments/${encodeURIComponent(id)}`, { teamId }),
      vercelRequest<unknown>(token, "GET", `/v3/deployments/${encodeURIComponent(id)}/events?builds=1&limit=-1`, { teamId }),
    ]);
    return { deploymentId: id, state: mapDeploymentState(dep.data.readyState ?? dep.data.state), lines: buildLogLines(events.data) };
  } catch (e) {
    toMagicError(e, "Couldn't read the build log.");
  }
}

/** Turn Vercel's events response into plain, redacted text lines. */
export function buildLogLines(data: unknown, max = 200): string[] {
  const events = Array.isArray(data) ? data : [];
  const lines: string[] = [];
  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const e = ev as { type?: string; text?: string; payload?: { text?: string } };
    if (e.type && !["stdout", "stderr", "command", "fatal", "exit"].includes(e.type)) continue;
    const text = e.payload?.text ?? e.text;
    if (typeof text !== "string" || !text.trim()) continue;
    // Strip ANSI colour codes, then redact.
    for (const l of text.replace(/\u001b\[[0-9;]*m/g, "").split("\n")) if (l.trim()) lines.push(redactString(l).slice(0, 500));
  }
  return lines.slice(-max);
}

// ── Environment variables (names only leave this module) ────────────────────

export type EnvVarInput = { key: string; value: string; targets: ("production" | "preview" | "development")[]; secret: boolean; source: string };

/**
 * Create or update environment variables on the website's Vercel project and
 * record their NAMES in magic_environment_variables. Values are sent to
 * Vercel only and never stored, logged or returned.
 */
export async function setProjectEnv(actor: Actor, projectId: string, vars: EnvVarInput[]): Promise<{ configured: string[] }> {
  if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not change websites.");
  await getProject(actor, projectId);
  for (const v of vars) {
    if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(v.key)) throw new MagicError("validation", `“${v.key}” isn't a valid setting name.`);
    if (v.secret && v.key.startsWith("NEXT_PUBLIC_")) throw new MagicError("validation", `${v.key} would be visible in the browser, so it can't be a secret.`);
    if (!v.targets.length) throw new MagicError("validation", `Choose where ${v.key} applies.`);
  }
  const row = await hostingResource(actor, projectId);
  if (!row || row.status !== "active") throw new MagicError("validation", "This website isn't on Vercel yet.");
  const { token, teamId } = await vercelAccessToken(actor.accountId, row.connection_id);
  try {
    await vercelRequest(token, "POST", `/v10/projects/${encodeURIComponent(row.external_id)}/env?upsert=true`, {
      teamId,
      body: vars.map((v) => ({
        key: v.key,
        value: v.value,
        target: v.targets,
        // "sensitive" values can't be read back from Vercel's dashboard or API; only allowed for non-development targets.
        type: v.secret && !v.targets.includes("development") ? "sensitive" : "encrypted",
      })),
    });
  } catch (e) {
    toMagicError(e, "Couldn't save the website's settings on Vercel.");
  }
  const admin = createAdminClient();
  const now = new Date().toISOString();
  for (const v of vars) {
    for (const environment of v.targets) {
      await admin.from("magic_environment_variables").upsert(
        {
          account_id: actor.accountId,
          project_id: projectId,
          name: v.key,
          source_provider: v.source,
          destination: "vercel",
          environment,
          visibility: v.secret ? "secret" : "public",
          status: "configured",
          last_verified_at: now,
          last_error: null,
        },
        { onConflict: "project_id,name,destination,environment" }
      );
    }
  }
  await audit({
    accountId: actor.accountId,
    projectId,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "vercel.env_set",
    summary: `Saved ${vars.length} setting${vars.length === 1 ? "" : "s"} on Vercel: ${vars.map((v) => v.key).join(", ")}`,
  });
  return { configured: vars.map((v) => v.key) };
}

/** Names (never values) of the variables currently on the Vercel project. */
export async function listProjectEnvNames(actor: Actor, projectId: string): Promise<{ key: string; targets: string[]; type: string }[]> {
  await getProject(actor, projectId);
  const row = await hostingResource(actor, projectId);
  if (!row || row.status !== "active") return [];
  const { token, teamId } = await vercelAccessToken(actor.accountId, row.connection_id);
  try {
    const { data } = await vercelRequest<{ envs?: { key: string; target?: string[] | string; type?: string }[] }>(token, "GET", `/v10/projects/${encodeURIComponent(row.external_id)}/env`, { teamId });
    return (data.envs ?? []).map((e) => ({ key: e.key, targets: Array.isArray(e.target) ? e.target : e.target ? [e.target] : [], type: e.type ?? "encrypted" }));
  } catch (e) {
    toMagicError(e, "Couldn't read the website's settings from Vercel.");
  }
}

/** Stop tracking the Vercel project in Magic. Nothing on Vercel changes. */
export async function detachHosting(actor: Actor, projectId: string): Promise<void> {
  if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not change websites.");
  await getProject(actor, projectId);
  const row = await hostingResource(actor, projectId);
  if (!row) return;
  await createAdminClient().from("magic_provider_resources").update({ status: "detached" }).eq("id", row.id).eq("account_id", actor.accountId);
  await audit({
    accountId: actor.accountId,
    projectId,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "vercel.project_detached",
    summary: `Stopped using Vercel project ${row.external_name ?? ""} in Magic (nothing on Vercel changed)`,
  });
}

async function recordHostingInContext(actor: Actor, projectId: string, name: string, url: string | null) {
  const admin = createAdminClient();
  const { data } = await admin.from("magic_project_context").select("architecture").eq("project_id", projectId).eq("account_id", actor.accountId).maybeSingle();
  if (!data) return;
  const architecture = { ...(data.architecture as Record<string, unknown>), hosting: { provider: "vercel", project: name, url } };
  await admin.from("magic_project_context").update({ architecture }).eq("project_id", projectId).eq("account_id", actor.accountId);
}

/** Plain-English Vercel status for "check connections". */
export async function vercelStatus(accountId: string): Promise<{ available: boolean; connections: { name: string | null; kind: string | null; status: string; problem: string | null }[] }> {
  if (!vercelAvailable()) return { available: false, connections: [] };
  const conns = await listVercelConnections(accountId);
  const out = [];
  for (const c of conns) {
    let status = c.status;
    let problem = c.last_error;
    if (c.status === "connected") {
      try {
        await vercelAccessToken(accountId, c.id);
      } catch (e) {
        status = "error";
        problem = e instanceof MagicError ? e.message : "Couldn't check Vercel right now.";
      }
    }
    out.push({ name: c.external_account_name, kind: c.metadata?.kind ?? null, status, problem });
  }
  return { available: true, connections: out };
}

/**
 * The website's live Vercel project plus a fresh token for its installation,
 * or null if the website isn't on Vercel yet. Used by the domain service.
 */
export async function hostingTarget(actor: Actor, projectId: string): Promise<{ vercelProjectId: string; vercelProjectName: string | null; connectionId: string | null; token: string; teamId: string | null } | null> {
  await getProject(actor, projectId);
  const row = await hostingResource(actor, projectId);
  if (!row || row.status !== "active") return null;
  const { token, teamId } = await vercelAccessToken(actor.accountId, row.connection_id);
  return { vercelProjectId: row.external_id, vercelProjectName: row.external_name, connectionId: row.connection_id, token, teamId };
}

/** Any active Vercel connection's token (for registrar look-ups before a website is on Vercel). */
export async function anyVercelToken(accountId: string): Promise<{ token: string; teamId: string | null; connectionId: string } | null> {
  const conns = (await listVercelConnections(accountId)).filter((c) => c.status === "connected");
  if (!conns.length) return null;
  const { token, teamId, connection } = await vercelAccessToken(accountId, conns[0].id);
  return { token, teamId, connectionId: connection.id };
}

export { toMagicError as vercelToMagicError };

/**
 * Whether the website's Vercel project already has a setting with this name
 * that Magic didn't put there for `source`. Names only: values are never read.
 * Returns null when Vercel can't be asked (treated by callers as "don't touch").
 */
export async function envSetByOthers(actor: Actor, projectId: string, key: string, source: string): Promise<boolean | null> {
  const row = await hostingResource(actor, projectId);
  if (!row || row.status !== "active") return null;
  try {
    const { token, teamId } = await vercelAccessToken(actor.accountId, row.connection_id);
    const { data } = await vercelRequest<{ envs?: { key?: string }[] }>(token, "GET", `/v10/projects/${encodeURIComponent(row.external_id)}/env`, { teamId });
    if (!(data.envs ?? []).some((e) => e.key === key)) return false;
  } catch {
    return null;
  }
  const { data: ours } = await createAdminClient()
    .from("magic_environment_variables")
    .select("id")
    .eq("account_id", actor.accountId)
    .eq("project_id", projectId)
    .eq("name", key)
    .eq("source_provider", source)
    .limit(1);
  return !(ours ?? []).length;
}
