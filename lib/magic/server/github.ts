// GitHub service for Magic Setup (Stage 3).
//
// Acts as the customer through a GitHub App *user* access token (8 h, with a
// single-use 6-month refresh token), stored encrypted in magic_credentials.
// Everything is keyed by the caller's Magic account id; customer-supplied
// values (repo names, owners) are validated and only ever used as path
// segments on api.github.com.
//
// Idempotency: a repository is recorded as `creating` BEFORE GitHub is asked
// to create it, and the starter commit carries a trailer naming the project,
// so a retry after any crash adopts what exists instead of duplicating it.

import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { githubConfig } from "../providers/github/config";
import { githubRequest } from "../providers/github/api";
import { refreshAccessToken, revokeUserToken, installUrl, GithubOAuthError, type GithubTokenSet } from "../providers/github/oauth";
import { ProviderError } from "../providers/types";
import { renderStarter, repositoryName } from "../templates/starter";
import { putCredential, getCredential, deleteCredentials } from "./credentials";
import { audit } from "./audit";
import { MagicError, getProject, type Actor } from "./projects";

// ── Types ───────────────────────────────────────────────────────────────────

export type GithubConnection = {
  id: string;
  account_id: string;
  status: string;
  external_account_id: string | null;
  external_account_name: string | null;
  last_verified_at: string | null;
  last_error: string | null;
};

export type GithubInstallation = {
  external_id: string;
  target_type: string | null;
  target_login: string | null;
  repository_selection: string | null;
  status: string;
};

export type RepositoryInfo = {
  id: string;
  fullName: string;
  url: string;
  defaultBranch: string;
  private: boolean;
  status: string;
  linked: boolean;
  recentCommits?: { sha: string; message: string; author: string | null; date: string | null; url: string }[];
  missing?: boolean;
  problem?: string | null;
};

type GhUser = { id: number; login: string };
type GhRepo = {
  id: number;
  name: string;
  full_name: string;
  html_url: string;
  default_branch: string;
  private: boolean;
  owner: { login: string; type: string };
  permissions?: { admin?: boolean; push?: boolean };
  archived?: boolean;
};

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
export const STARTER_TRAILER = "Magic-Setup-Project";

export function githubAvailable(): boolean {
  return githubConfig() !== null;
}

function toMagicError(e: unknown, fallback: string): never {
  if (e instanceof MagicError) throw e;
  if (e instanceof ProviderError) {
    const msg: Record<string, string> = {
      unauthorised: "GitHub access has expired. Reconnect GitHub on the Connections page.",
      forbidden: "Magic Setup doesn't have permission for that on GitHub. Check which accounts and repositories the app can use.",
      not_found: "GitHub couldn't find that repository, or Magic Setup can't see it.",
      rate_limited: "GitHub is asking Magic to slow down. Try again in a few minutes.",
      unavailable: "GitHub isn't responding right now. Try again shortly.",
    };
    throw new MagicError(e.kind === "validation" || e.kind === "conflict" ? "validation" : "internal", msg[e.kind] ?? `${fallback} ${e.message}`);
  }
  throw new MagicError("internal", fallback);
}

// ── Connections + tokens ────────────────────────────────────────────────────

export async function getGithubConnection(accountId: string): Promise<GithubConnection | null> {
  const admin = createAdminClient();
  const { data } = await admin
    .from("magic_provider_connections")
    .select("id, account_id, status, external_account_id, external_account_name, last_verified_at, last_error")
    .eq("account_id", accountId)
    .eq("provider", "github")
    .in("status", ["connected", "expired", "error"])
    .order("connected_at", { ascending: false, nullsFirst: false })
    .limit(1)
    .maybeSingle();
  return (data as GithubConnection | null) ?? null;
}

async function storeTokens(accountId: string, connectionId: string, t: GithubTokenSet) {
  await putCredential(accountId, connectionId, "access_token", t.accessToken, t.accessExpiresAt);
  if (t.refreshToken) await putCredential(accountId, connectionId, "refresh_token", t.refreshToken, t.refreshExpiresAt);
}

/** After the OAuth callback: identify the GitHub user, upsert the connection, store tokens. */
export async function saveGithubAuthorisation(input: {
  accountId: string;
  userId: string;
  tokens: GithubTokenSet;
}): Promise<{ connectionId: string; login: string }> {
  const { data: me } = await githubRequest<GhUser>(input.tokens.accessToken, "GET", "/user");
  const admin = createAdminClient();
  const now = new Date().toISOString();
  const fields = {
    status: "connected",
    external_account_name: me.login,
    connected_by: input.userId,
    connected_at: now,
    last_verified_at: now,
    last_error: null,
    revoked_at: null,
    refresh_lock_until: null,
  };
  const { data: existing } = await admin
    .from("magic_provider_connections")
    .select("id")
    .eq("account_id", input.accountId)
    .eq("provider", "github")
    .eq("external_account_id", String(me.id))
    .maybeSingle();
  let connectionId: string;
  if (existing) {
    connectionId = existing.id as string;
    const { error } = await admin.from("magic_provider_connections").update(fields).eq("id", connectionId);
    if (error) throw new MagicError("internal", "Couldn't save the GitHub connection.");
  } else {
    const { data, error } = await admin
      .from("magic_provider_connections")
      .insert({ ...fields, account_id: input.accountId, provider: "github", external_account_id: String(me.id) })
      .select("id")
      .single();
    if (error || !data) throw new MagicError("internal", "Couldn't save the GitHub connection.");
    connectionId = data.id as string;
  }
  await storeTokens(input.accountId, connectionId, input.tokens);
  await audit({
    accountId: input.accountId,
    actorType: "user",
    actorUserId: input.userId,
    action: "github.connected",
    summary: `Connected GitHub as ${me.login}`,
  });
  return { connectionId, login: me.login };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A valid user access token for the account's GitHub connection, refreshing
 * it when it's within 5 minutes of expiry. GitHub refresh tokens are single
 * use, so only the holder of a short DB lease refreshes; others wait for it.
 */
export async function githubAccessToken(accountId: string): Promise<{ token: string; connection: GithubConnection }> {
  const cfg = githubConfig();
  if (!cfg) throw new MagicError("validation", "GitHub isn't switched on in Magic Setup yet.");
  const connection = await getGithubConnection(accountId);
  if (!connection || connection.status !== "connected") {
    throw new MagicError("validation", "GitHub isn't connected. Connect it on the Connections page first.");
  }
  const admin = createAdminClient();

  for (let attempt = 0; attempt < 12; attempt++) {
    const access = await getCredential(accountId, connection.id, "access_token");
    if (access && (!access.expiresAt || access.expiresAt.getTime() - Date.now() > 5 * 60_000)) {
      return { token: access.value, connection };
    }
    // Try to take the refresh lease.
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
      if (!refresh || (refresh.expiresAt && refresh.expiresAt.getTime() < Date.now())) {
        await markConnection(connection.id, "expired", "GitHub access expired. Please reconnect.");
        throw new MagicError("validation", "GitHub access has expired. Reconnect GitHub on the Connections page.");
      }
      let tokens: GithubTokenSet;
      try {
        tokens = await refreshAccessToken(cfg, refresh.value);
      } catch (e) {
        if (e instanceof GithubOAuthError && e.code !== "unavailable" && !e.code.startsWith("http_5")) {
          await markConnection(connection.id, "expired", "GitHub refused to renew access. Please reconnect.");
          throw new MagicError("validation", "GitHub access has expired. Reconnect GitHub on the Connections page.");
        }
        throw new MagicError("internal", "Couldn't reach GitHub to renew access. Try again shortly.");
      }
      await storeTokens(accountId, connection.id, tokens);
      return { token: tokens.accessToken, connection };
    } finally {
      await admin.from("magic_provider_connections").update({ refresh_lock_until: null }).eq("id", connection.id);
    }
  }
  throw new MagicError("internal", "GitHub access is being renewed. Try again in a moment.");
}

async function markConnection(id: string, status: "expired" | "revoked" | "error", error: string | null) {
  const admin = createAdminClient();
  await admin
    .from("magic_provider_connections")
    .update({ status, last_error: error, ...(status === "revoked" ? { revoked_at: new Date().toISOString() } : {}) })
    .eq("id", id);
}

// ── Installations ───────────────────────────────────────────────────────────

type GhInstallation = {
  id: number;
  app_slug?: string;
  account: { login: string; id: number; type: string } | null;
  target_type: string;
  repository_selection: string;
  suspended_at: string | null;
};

/** Mirror the installations this user can see for Magic's app into the account. */
export async function syncInstallations(accountId: string, token?: string): Promise<GithubInstallation[]> {
  const cfg = githubConfig();
  const { token: tok, connection } = token
    ? { token, connection: await getGithubConnection(accountId) }
    : await githubAccessToken(accountId);
  const { data } = await githubRequest<{ installations: GhInstallation[] }>(tok, "GET", "/user/installations?per_page=100");
  const ours = (data.installations ?? []).filter((i) => !cfg || !i.app_slug || i.app_slug === cfg.slug);
  const admin = createAdminClient();
  const seen = new Set<string>();
  for (const i of ours) {
    seen.add(String(i.id));
    await admin.from("magic_provider_installations").upsert(
      {
        account_id: accountId,
        connection_id: connection?.id ?? null,
        provider: "github",
        external_id: String(i.id),
        target_type: i.account?.type ?? i.target_type,
        target_login: i.account?.login ?? null,
        target_id: i.account ? String(i.account.id) : null,
        repository_selection: i.repository_selection,
        status: i.suspended_at ? "suspended" : "active",
      },
      { onConflict: "account_id,provider,external_id" }
    );
  }
  // Installations this user can no longer see.
  const { data: rows } = await admin
    .from("magic_provider_installations")
    .select("external_id")
    .eq("account_id", accountId)
    .eq("provider", "github")
    .neq("status", "deleted");
  for (const r of rows ?? []) {
    if (!seen.has(r.external_id as string)) {
      await admin
        .from("magic_provider_installations")
        .update({ status: "deleted" })
        .eq("account_id", accountId)
        .eq("provider", "github")
        .eq("external_id", r.external_id);
    }
  }
  if (connection) {
    await admin.from("magic_provider_connections").update({ last_verified_at: new Date().toISOString() }).eq("id", connection.id);
  }
  return listInstallations(accountId);
}

export async function listInstallations(accountId: string): Promise<GithubInstallation[]> {
  const admin = createAdminClient();
  const { data } = await admin
    .from("magic_provider_installations")
    .select("external_id, target_type, target_login, repository_selection, status")
    .eq("account_id", accountId)
    .eq("provider", "github")
    .neq("status", "deleted")
    .order("target_type", { ascending: false });
  return (data ?? []) as GithubInstallation[];
}

export function githubInstallUrl(): string | null {
  const cfg = githubConfig();
  return cfg ? installUrl(cfg) : null;
}

// ── Disconnect ──────────────────────────────────────────────────────────────

/** Revoke Magic's GitHub token (best effort) and delete it. Never touches repositories. */
export async function disconnectGithub(accountId: string, userId: string): Promise<boolean> {
  const connection = await getGithubConnection(accountId);
  if (!connection) return false;
  const cfg = githubConfig();
  const access = await getCredential(accountId, connection.id, "access_token");
  const revoked = cfg && access ? await revokeUserToken(cfg, access.value) : false;
  await deleteCredentials(accountId, connection.id);
  await markConnection(connection.id, "revoked", null);
  const admin = createAdminClient();
  await admin.from("magic_provider_installations").delete().eq("account_id", accountId).eq("provider", "github");
  await audit({
    accountId,
    actorType: "user",
    actorUserId: userId,
    action: "github.disconnected",
    summary: `Disconnected GitHub${connection.external_account_name ? ` (${connection.external_account_name})` : ""}. Your repositories were not changed.`,
    details: { tokenRevokedAtGithub: revoked },
  });
  return true;
}

// ── Repositories ────────────────────────────────────────────────────────────

type ResourceRow = {
  id: string;
  external_id: string;
  external_name: string | null;
  external_url: string | null;
  status: string;
  metadata: Record<string, unknown>;
};

async function repoResource(actor: Actor, projectId: string): Promise<ResourceRow | null> {
  const admin = createAdminClient();
  const { data } = await admin
    .from("magic_provider_resources")
    .select("id, external_id, external_name, external_url, status, metadata")
    .eq("account_id", actor.accountId)
    .eq("project_id", projectId)
    .eq("provider", "github")
    .eq("resource_type", "repository")
    .in("status", ["creating", "active", "error"])
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return (data as ResourceRow | null) ?? null;
}

function repoInfo(row: ResourceRow): RepositoryInfo {
  return {
    id: row.external_id,
    fullName: row.external_name ?? "",
    url: row.external_url ?? "",
    defaultBranch: String(row.metadata.default_branch ?? "main"),
    private: row.metadata.private !== false,
    status: row.status,
    linked: row.metadata.linked === true,
    problem: typeof row.metadata.problem === "string" ? row.metadata.problem : null,
  };
}

export async function getProjectRepository(actor: Actor, projectId: string, opts: { live?: boolean } = {}): Promise<RepositoryInfo | null> {
  await getProject(actor, projectId);
  const row = await repoResource(actor, projectId);
  if (!row) return null;
  const info = repoInfo(row);
  if (!opts.live || row.status !== "active") return info;
  try {
    const { token } = await githubAccessToken(actor.accountId);
    const repo = await githubRequest<GhRepo>(token, "GET", `/repositories/${encodeURIComponent(row.external_id)}`, { allow: [404] });
    if (repo.status === 404) return { ...info, missing: true };
    const commits = await githubRequest<{ sha: string; html_url: string; commit: { message: string; author: { name?: string; date?: string } | null } }[]>(
      token,
      "GET",
      `/repos/${repo.data.full_name}/commits?per_page=5&sha=${encodeURIComponent(repo.data.default_branch)}`,
      { allow: [409] }
    );
    return {
      ...info,
      fullName: repo.data.full_name,
      url: repo.data.html_url,
      defaultBranch: repo.data.default_branch,
      private: repo.data.private,
      recentCommits: Array.isArray(commits.data)
        ? commits.data.map((c) => ({
            sha: c.sha.slice(0, 7),
            message: c.commit.message.split("\n")[0].slice(0, 200),
            author: c.commit.author?.name ?? null,
            date: c.commit.author?.date ?? null,
            url: c.html_url,
          }))
        : [],
    };
  } catch {
    return info;
  }
}

/** Repositories the customer has let Magic's app use (first 100 per installation). */
export async function listAccessibleRepositories(actor: Actor): Promise<{ fullName: string; private: boolean; canWrite: boolean }[]> {
  try {
    const { token } = await githubAccessToken(actor.accountId);
    const installs = (await listInstallations(actor.accountId)).filter((i) => i.status === "active");
    const out: { fullName: string; private: boolean; canWrite: boolean }[] = [];
    for (const i of installs.slice(0, 10)) {
      const { data } = await githubRequest<{ repositories: GhRepo[] }>(token, "GET", `/user/installations/${encodeURIComponent(i.external_id)}/repositories?per_page=100`);
      for (const r of data.repositories ?? []) out.push({ fullName: r.full_name, private: r.private, canWrite: !!r.permissions?.push });
    }
    return out.sort((a, b) => a.fullName.localeCompare(b.fullName));
  } catch (e) {
    toMagicError(e, "Couldn't list your GitHub repositories.");
  }
}

async function upsertResource(actor: Actor, projectId: string, connectionId: string, fields: Partial<ResourceRow> & { external_id: string }, rowId?: string): Promise<string> {
  const admin = createAdminClient();
  if (rowId) {
    const { error } = await admin.from("magic_provider_resources").update(fields).eq("id", rowId).eq("account_id", actor.accountId);
    if (error) throw new MagicError("internal", "Couldn't record the repository.");
    return rowId;
  }
  const { data, error } = await admin
    .from("magic_provider_resources")
    .insert({ ...fields, account_id: actor.accountId, project_id: projectId, connection_id: connectionId, provider: "github", resource_type: "repository" })
    .select("id")
    .single();
  if (error || !data) throw new MagicError("internal", "Couldn't record the repository.");
  return data.id as string;
}

async function waitForRef(token: string, fullName: string, branch: string): Promise<string> {
  for (let i = 0; i < 6; i++) {
    const ref = await githubRequest<{ object: { sha: string } }>(token, "GET", `/repos/${fullName}/git/ref/heads/${encodeURIComponent(branch)}`, { allow: [404, 409] });
    if (ref.status === 200) return ref.data.object.sha;
    await sleep(1000 * (i + 1));
  }
  throw new MagicError("internal", "GitHub created the repository but its first commit isn't ready yet. Try again in a minute.");
}

/**
 * Create the project's private repository in the customer's GitHub account
 * (or an organisation where Magic's app is installed) and push the starter as
 * one commit. Safe to retry.
 */
export async function createProjectRepository(
  actor: Actor,
  projectId: string,
  opts: { owner?: string; name?: string } = {}
): Promise<RepositoryInfo & { created: boolean }> {
  if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not change websites.");
  const project = await getProject(actor, projectId);
  if (!project.setup_plan) throw new MagicError("validation", "Finish the setup questions first, so Magic knows which starter to use.");

  const existing = await repoResource(actor, projectId);
  if (existing?.status === "active") {
    if (existing.metadata.starter_commit_sha || existing.metadata.linked) return { ...repoInfo(existing), created: false };
  }

  const { token, connection } = await githubAccessToken(actor.accountId);
  try {
    const { data: me } = await githubRequest<GhUser>(token, "GET", "/user");
    const owner = (opts.owner ?? (existing?.metadata.owner as string | undefined) ?? me.login).trim();
    const name = repositoryName(opts.name ?? (existing?.metadata.name as string | undefined) ?? project.slug);
    if (!OWNER_RE.test(owner) || !REPO_RE.test(name)) throw new MagicError("validation", "That isn't a valid GitHub account or repository name.");

    const installs = (await syncInstallations(actor.accountId, token)).filter((i) => i.status === "active");
    const install = installs.find((i) => i.target_login?.toLowerCase() === owner.toLowerCase());
    if (!install) {
      const url = githubInstallUrl();
      throw new MagicError(
        "validation",
        `Magic Setup isn't installed on the GitHub account “${owner}” yet. Install it there first${url ? `: ${url}` : " from the Connections page"}.`
      );
    }
    const isOrg = install.target_type === "Organization";

    // 1. Record intent before calling GitHub (crash-safe).
    let rowId = existing?.id;
    let repo: GhRepo | null = null;
    if (existing && existing.status !== "active") {
      const probe = await githubRequest<GhRepo>(token, "GET", `/repos/${owner}/${name}`, { allow: [404] });
      if (probe.status === 200) repo = probe.data;
    }
    if (!rowId) {
      rowId = await upsertResource(actor, projectId, connection.id, {
        external_id: `pending:${owner}/${name}`,
        external_name: `${owner}/${name}`,
        status: "creating",
        metadata: { owner, name, installation_id: install.external_id },
      });
    }

    // 2. Create the repository.
    let created = false;
    if (!repo) {
      const body = {
        name,
        description: (project.description ?? `${project.name}, set up with Magic Setup`).replace(/\s+/g, " ").slice(0, 300),
        private: true,
        auto_init: true,
        has_wiki: false,
      };
      try {
        const res = await githubRequest<GhRepo>(token, "POST", isOrg ? `/orgs/${owner}/repos` : "/user/repos", { body });
        repo = res.data;
        created = true;
      } catch (e) {
        if (e instanceof ProviderError && e.kind === "conflict") {
          await createAdminClient().from("magic_provider_resources").delete().eq("id", rowId).eq("status", "creating");
          throw new MagicError("validation", `A repository called “${owner}/${name}” already exists. Choose another name, or link that repository instead.`);
        }
        throw e;
      }
    }
    await upsertResource(
      actor,
      projectId,
      connection.id,
      {
        external_id: String(repo.id),
        external_name: repo.full_name,
        external_url: repo.html_url,
        status: "creating",
        metadata: { owner: repo.owner.login, name: repo.name, installation_id: install.external_id, default_branch: repo.default_branch, private: repo.private },
      },
      rowId
    );
    if (created) {
      await audit({
        accountId: actor.accountId,
        projectId,
        actorType: actor.via,
        actorUserId: actor.userId,
        action: "github.repository_created",
        summary: `Created private GitHub repository ${repo.full_name}`,
      });
    }

    // 3. Push the starter as one commit (Git Data API: 3 writes, not one per file).
    const headSha = await waitForRef(token, repo.full_name, repo.default_branch);
    const head = await githubRequest<{ message: string }>(token, "GET", `/repos/${repo.full_name}/git/commits/${headSha}`);
    let starterSha = headSha;
    if (!head.data.message.includes(`${STARTER_TRAILER}: ${project.id}`)) {
      const files = renderStarter({
        name: project.name,
        slug: repo.name,
        description: project.description,
        siteType: (project.site_type as never) ?? null,
        plan: project.setup_plan,
        repoFullName: repo.full_name,
      });
      const tree = await githubRequest<{ sha: string }>(token, "POST", `/repos/${repo.full_name}/git/trees`, {
        body: { tree: Object.entries(files).map(([path, content]) => ({ path, mode: "100644", type: "blob", content })) },
      });
      const commit = await githubRequest<{ sha: string }>(token, "POST", `/repos/${repo.full_name}/git/commits`, {
        body: {
          message: `Start ${project.name.replace(/\s+/g, " ").slice(0, 80)} with Magic Setup\n\nStarter: ${project.setup_plan.templateLabel}\n\n${STARTER_TRAILER}: ${project.id}`,
          tree: tree.data.sha,
          parents: [headSha],
        },
      });
      await githubRequest(token, "PATCH", `/repos/${repo.full_name}/git/refs/heads/${encodeURIComponent(repo.default_branch)}`, {
        body: { sha: commit.data.sha, force: false },
      });
      starterSha = commit.data.sha;
      await audit({
        accountId: actor.accountId,
        projectId,
        actorType: actor.via,
        actorUserId: actor.userId,
        action: "github.starter_pushed",
        summary: `Added the starter website and project docs to ${repo.full_name}`,
        details: { files: Object.keys(files).length },
      });
    }

    await upsertResource(
      actor,
      projectId,
      connection.id,
      {
        external_id: String(repo.id),
        status: "active",
        metadata: {
          owner: repo.owner.login,
          name: repo.name,
          installation_id: install.external_id,
          default_branch: repo.default_branch,
          private: repo.private,
          starter_commit_sha: starterSha,
        },
      },
      rowId
    );
    await recordRepoInContext(actor, projectId, repo.full_name, repo.html_url);
    return {
      id: String(repo.id),
      fullName: repo.full_name,
      url: repo.html_url,
      defaultBranch: repo.default_branch,
      private: repo.private,
      status: "active",
      linked: false,
      created,
    };
  } catch (e) {
    toMagicError(e, "Couldn't create the GitHub repository.");
  }
}

/** Use an existing repository for the project. Magic doesn't change its contents. */
export async function linkRepository(actor: Actor, projectId: string, fullName: string): Promise<RepositoryInfo> {
  if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not change websites.");
  await getProject(actor, projectId);
  const [owner, name, extra] = fullName.trim().split("/");
  if (extra !== undefined || !owner || !name || !OWNER_RE.test(owner) || !REPO_RE.test(name)) {
    throw new MagicError("validation", "Use the form owner/repository, e.g. sunny-salon/website.");
  }
  const existing = await repoResource(actor, projectId);
  if (existing) throw new MagicError("validation", "This website already has a repository. Detach it first to use a different one.");
  const { token, connection } = await githubAccessToken(actor.accountId);
  try {
    const { data: repo } = await githubRequest<GhRepo>(token, "GET", `/repos/${owner}/${name}`);
    if (!repo.permissions?.push) throw new MagicError("validation", "You don't have write access to that repository on GitHub.");
    const installs = await syncInstallations(actor.accountId, token);
    const install = installs.find((i) => i.status === "active" && i.target_login?.toLowerCase() === repo.owner.login.toLowerCase());
    if (!install) throw new MagicError("validation", `Magic Setup isn't installed on “${repo.owner.login}”. Install it there and give it access to this repository first.`);
    const rowId = await upsertResource(actor, projectId, connection.id, {
      external_id: String(repo.id),
      external_name: repo.full_name,
      external_url: repo.html_url,
      status: "active",
      metadata: { owner: repo.owner.login, name: repo.name, installation_id: install.external_id, default_branch: repo.default_branch, private: repo.private, linked: true },
    });
    void rowId;
    await audit({
      accountId: actor.accountId,
      projectId,
      actorType: actor.via,
      actorUserId: actor.userId,
      action: "github.repository_linked",
      summary: `Linked existing repository ${repo.full_name}`,
    });
    await recordRepoInContext(actor, projectId, repo.full_name, repo.html_url);
    return { id: String(repo.id), fullName: repo.full_name, url: repo.html_url, defaultBranch: repo.default_branch, private: repo.private, status: "active", linked: true };
  } catch (e) {
    toMagicError(e, "Couldn't link that repository.");
  }
}

/** Stop tracking the repository in Magic. Nothing on GitHub changes. */
export async function detachRepository(actor: Actor, projectId: string): Promise<void> {
  if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not change websites.");
  await getProject(actor, projectId);
  const row = await repoResource(actor, projectId);
  if (!row) return;
  const admin = createAdminClient();
  await admin.from("magic_provider_resources").update({ status: "detached" }).eq("id", row.id).eq("account_id", actor.accountId);
  await audit({
    accountId: actor.accountId,
    projectId,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "github.repository_detached",
    summary: `Stopped using ${row.external_name ?? "the repository"} in Magic (nothing on GitHub changed)`,
  });
}

async function recordRepoInContext(actor: Actor, projectId: string, fullName: string, url: string) {
  const admin = createAdminClient();
  const { data } = await admin
    .from("magic_project_context")
    .select("architecture")
    .eq("project_id", projectId)
    .eq("account_id", actor.accountId)
    .maybeSingle();
  if (!data) return;
  const architecture = { ...(data.architecture as Record<string, unknown>), repository: { provider: "github", fullName, url } };
  await admin.from("magic_project_context").update({ architecture }).eq("project_id", projectId).eq("account_id", actor.accountId);
}

/** Plain-English GitHub status for the MCP "check connections" tool. */
export async function githubStatus(accountId: string): Promise<{
  available: boolean;
  connected: boolean;
  login: string | null;
  status: string | null;
  installations: GithubInstallation[];
  problem: string | null;
}> {
  if (!githubAvailable()) return { available: false, connected: false, login: null, status: null, installations: [], problem: null };
  const conn = await getGithubConnection(accountId);
  if (!conn) return { available: true, connected: false, login: null, status: null, installations: [], problem: null };
  if (conn.status !== "connected") {
    return { available: true, connected: false, login: conn.external_account_name, status: conn.status, installations: [], problem: conn.last_error ?? "Reconnect GitHub." };
  }
  try {
    const installations = await syncInstallations(accountId);
    return {
      available: true,
      connected: true,
      login: conn.external_account_name,
      status: "connected",
      installations,
      problem: installations.some((i) => i.status === "active") ? null : "Magic Setup isn't installed on any GitHub account yet, so it can't create repositories.",
    };
  } catch (e) {
    return {
      available: true,
      connected: false,
      login: conn.external_account_name,
      status: "error",
      installations: [],
      problem: e instanceof MagicError ? e.message : "Couldn't check GitHub right now.",
    };
  }
}

/**
 * The website's active repository, with a token. Server-only: the token never
 * leaves lib/magic/server. Null if there's no repository or GitHub isn't connected.
 */
export async function repositoryAccess(actor: Actor, projectId: string): Promise<{ token: string; id: string; fullName: string; defaultBranch: string } | null> {
  await getProject(actor, projectId);
  const row = await repoResource(actor, projectId);
  if (!row || row.status !== "active" || !row.external_name) return null;
  try {
    const { token } = await githubAccessToken(actor.accountId);
    return { token, id: row.external_id, fullName: row.external_name, defaultBranch: String(row.metadata.default_branch ?? "main") };
  } catch {
    return null;
  }
}
