// Backups and restores (Stage 8b). See lib/magic/backup-plan.ts for what can
// and can't be backed up. Magic configuration snapshots live in magic_backups
// (provider "magic", kind "config_snapshot", contents in `details`); database
// backups are listed live from Supabase. The only restore Magic carries out
// itself is point-in-time recovery, and only from an approved request.
//
// magic_backups is service-role written; every query is scoped by account_id.

import "server-only";
import { requireFeature } from "./entitlements";
import { createAdminClient } from "@/lib/supabase/admin";
import { supabaseRequest, SupabaseApiError } from "../providers/supabase/api";
import { apexDomain } from "../domains";
import {
  dbBackupNote,
  diffSnapshot,
  parseDbBackups,
  parseSnapshot,
  snapshotSummary,
  validatePitrTarget,
  type ConfigSnapshot,
  type DbBackupInfo,
  type RestoreOption,
  type SnapshotDiff,
  type SnapshotPart,
} from "../backup-plan";
import { publicRecords } from "./dns";
import { getProjectRepository } from "./github";
import { databaseAccess, getDatabaseSchema, organizationPlan } from "./supabase";
import { getProductionState, listProjectEnvNames } from "./vercel";
import { requestApproval, type ApprovalRow } from "./approvals";
import { audit } from "./audit";
import { MagicError, getProject, type Actor } from "./projects";
import { safeErrorMessage } from "../redact";

const KEEP_SNAPSHOTS = 20;
const SNAPSHOT_DAYS = 180;

export type MagicBackupView = { id: string; kind: string; status: string; summary: string | null; createdAt: string; expiresAt: string | null; parts: SnapshotPart[] };
export type BackupsOverview = {
  snapshots: MagicBackupView[];
  database: (DbBackupInfo & { name: string; note: string; dashboardUrl: string }) | null;
  databaseProblem: string | null;
};

function assertWrite(actor: Actor) {
  if (!actor.canWrite) throw new MagicError("forbidden", "Your role on this workspace can view but not change websites.");
}

async function part<T>(key: SnapshotPart["key"], parts: SnapshotPart[], fn: () => Promise<T | null>, skipNote: string): Promise<T | null> {
  try {
    const v = await fn();
    parts.push({ key, status: v === null ? "skipped" : "saved", note: v === null ? skipNote : null });
    return v;
  } catch (e) {
    parts.push({ key, status: "failed", note: (e instanceof MagicError ? e.message : safeErrorMessage(e)).slice(0, 200) });
    return null;
  }
}

/** Read everything a configuration snapshot holds, as it is right now. */
async function currentConfiguration(actor: Actor, projectId: string): Promise<ConfigSnapshot> {
  const parts: SnapshotPart[] = [];
  const { data: rows } = await createAdminClient().from("magic_domains").select("hostname, is_canonical, redirect_to").eq("account_id", actor.accountId).eq("project_id", projectId);
  const domains = ((rows ?? []) as { hostname: string; is_canonical: boolean; redirect_to: string | null }[]).map((r) => ({ hostname: r.hostname, isCanonical: r.is_canonical, redirectTo: r.redirect_to }));
  parts.push({ key: "domains", status: domains.length ? "saved" : "skipped", note: domains.length ? null : "No domains connected." });
  const main = domains.find((d) => d.isCanonical) ?? domains[0];
  const [dns, env, production, code, database] = await Promise.all([
    part("dns", parts, async () => (main ? { apex: apexDomain(main.hostname), records: (await publicRecords(apexDomain(main.hostname), domains.map((d) => d.hostname))).records } : null), "No domain."),
    part("env", parts, async () => {
      const envs = await listProjectEnvNames(actor, projectId);
      return envs.length ? envs.map((e) => ({ key: e.key, targets: e.targets, type: e.type })) : null;
    }, "No settings on Vercel (or the website isn't on Vercel)."),
    part("production", parts, async () => {
      const p = await getProductionState(actor, projectId);
      const cur = p?.deployments.find((d) => d.id === p.currentId);
      return cur ? { deploymentId: cur.id, createdAt: cur.createdAt, url: cur.url } : null;
    }, "Nothing live on Vercel yet."),
    part("code", parts, async () => {
      const r = await getProjectRepository(actor, projectId, { live: true });
      const c = r?.recentCommits?.[0];
      return r && c ? { repository: r.fullName, branch: r.defaultBranch, commit: c.sha, message: c.message } : null;
    }, "No repository, or it has no commits."),
    part("database", parts, async () => {
      const db = await databaseAccess(actor, projectId);
      if (!db) return null;
      const s = await getDatabaseSchema(actor, projectId);
      return { ref: s.ref, tables: s.tables.map((t) => ({ name: t.name, columns: t.columns.length, rls: t.rlsEnabled })) };
    }, "No database."),
  ]);
  return { version: 1, domains, dns, env, production, code, database, parts };
}

/** Save a Magic configuration snapshot (no values of secret settings are ever stored). */
export async function createConfigSnapshot(actor: Actor, projectId: string): Promise<MagicBackupView> {
  assertWrite(actor);
  requireFeature(actor, "backups");
  await getProject(actor, projectId);
  const snap = await currentConfiguration(actor, projectId);
  const admin = createAdminClient();
  const now = new Date();
  const ok = snap.parts.some((p) => p.status === "saved");
  const { data, error } = await admin
    .from("magic_backups")
    .insert({
      account_id: actor.accountId,
      project_id: projectId,
      provider: "magic",
      kind: "config_snapshot",
      status: ok ? "completed" : "failed",
      summary: snapshotSummary(snap).slice(0, 300),
      details: snap,
      completed_at: now.toISOString(),
      expires_at: new Date(now.getTime() + SNAPSHOT_DAYS * 86400_000).toISOString(),
    })
    .select("id, kind, status, summary, created_at, expires_at, details")
    .single();
  if (error || !data) throw new MagicError("internal", "Couldn't save the snapshot.");
  // Keep the newest few.
  const { data: old } = await admin.from("magic_backups").select("id").eq("account_id", actor.accountId).eq("project_id", projectId).eq("kind", "config_snapshot").order("created_at", { ascending: false }).range(KEEP_SNAPSHOTS, KEEP_SNAPSHOTS + 50);
  if (old?.length) await admin.from("magic_backups").delete().in("id", old.map((o) => o.id)).eq("account_id", actor.accountId);
  await audit({ accountId: actor.accountId, projectId, actorType: actor.via, actorUserId: actor.userId, action: "backup.config_snapshot", summary: snapshotSummary(snap) });
  return toView(data);
}

function toView(r: { id: string; kind: string; status: string; summary: string | null; created_at: string; expires_at: string | null; details?: unknown }): MagicBackupView {
  return { id: r.id, kind: r.kind, status: r.status, summary: r.summary, createdAt: r.created_at, expiresAt: r.expires_at, parts: parseSnapshot(r.details)?.parts ?? [] };
}

async function dbBackups(actor: Actor, projectId: string): Promise<{ info: BackupsOverview["database"]; problem: string | null; ref: string | null }> {
  const db = await databaseAccess(actor, projectId).catch(() => null);
  if (!db) return { info: null, problem: null, ref: null };
  try {
    const [{ data }, plan] = await Promise.all([supabaseRequest<unknown>(db.token, "GET", `/v1/projects/${db.ref}/database/backups`, { retries: 1 }), organizationPlan(db.token, db.organizationSlug)]);
    const info = parseDbBackups(data, plan);
    return { info: { ...info, name: db.name, note: dbBackupNote(info), dashboardUrl: `${db.dashboardUrl}/database/backups/scheduled` }, problem: null, ref: db.ref };
  } catch (e) {
    const msg = e instanceof SupabaseApiError && (e.status === 403 || e.status === 401) ? "The Supabase connection isn't allowed to read backups. Reconnect Supabase to grant it." : `Couldn't read the database's backups: ${safeErrorMessage(e)}`;
    return { info: null, problem: msg.slice(0, 300), ref: db.ref };
  }
}

export async function listBackups(actor: Actor, projectId: string): Promise<BackupsOverview> {
  await getProject(actor, projectId);
  const [{ data }, db] = await Promise.all([
    createAdminClient().from("magic_backups").select("id, kind, status, summary, created_at, expires_at, details").eq("account_id", actor.accountId).eq("project_id", projectId).order("created_at", { ascending: false }).limit(KEEP_SNAPSHOTS),
    dbBackups(actor, projectId),
  ]);
  return { snapshots: (data ?? []).map(toView), database: db.info, databaseProblem: db.problem };
}

export type RestorePlan = { options: RestoreOption[]; snapshot: { id: string; createdAt: string; diff: SnapshotDiff } | null };

/** Every way back, and what each takes. Changes nothing. */
export async function planRestore(actor: Actor, projectId: string, opts: { snapshotId?: string | null } = {}): Promise<RestorePlan> {
  await getProject(actor, projectId);
  const options: RestoreOption[] = [];
  const prod = await getProductionState(actor, projectId).catch(() => null);
  if (prod) {
    options.push(
      prod.rollbackTargets.length
        ? { key: "code", title: "Put an earlier version of the website back live", how: "approval", steps: ["Choose an earlier working version on the Deployments or Health page (or ask Claude to roll back).", "You approve; Vercel switches the live website within a minute. Nothing is deleted."] }
        : { key: "code", title: "Put an earlier version of the website back live", how: "unavailable", steps: ["There's no earlier working version of the live website yet."] }
    );
  }
  const db = await dbBackups(actor, projectId);
  if (db.info) {
    if (db.info.pitrEnabled && db.info.window) {
      options.push({
        key: "database_pitr",
        title: "Restore the database to an earlier moment",
        how: "approval",
        steps: [
          `Pick a time between ${new Date(db.info.window.earliest * 1000).toISOString()} and ${new Date(db.info.window.latest * 1000).toISOString()} (UTC).`,
          "Everything written to the database after that moment is lost. The database is offline while it restores.",
          "You approve; Supabase restores it.",
        ],
        link: db.info.dashboardUrl,
      });
    } else if (db.info.backups.some((b) => b.status === "COMPLETED")) {
      options.push({ key: "database_daily", title: "Restore the database from a daily backup", how: "manual", steps: ["Open the database's backups in Supabase and choose one to restore.", "Everything written after that backup is lost; the database is offline while it restores."], link: db.info.dashboardUrl });
    } else {
      options.push({ key: "database_dump", title: "Keep your own database backup", how: "manual", steps: [db.info.note, "With the Supabase CLI: supabase db dump --db-url <your connection string> -f backup.sql (data: add --data-only to a second file)."], link: db.info.dashboardUrl });
    }
  } else if (db.problem) {
    options.push({ key: "database_daily", title: "Database backups", how: "unavailable", steps: [db.problem] });
  }

  let snapshot: RestorePlan["snapshot"] = null;
  const admin = createAdminClient();
  let q = admin.from("magic_backups").select("id, created_at, details").eq("account_id", actor.accountId).eq("project_id", projectId).eq("kind", "config_snapshot").eq("status", "completed");
  if (opts.snapshotId) {
    if (!/^[0-9a-f-]{36}$/i.test(opts.snapshotId)) throw new MagicError("not_found", "That snapshot doesn't exist.");
    q = q.eq("id", opts.snapshotId);
  }
  const { data: snapRow } = await q.order("created_at", { ascending: false }).limit(1).maybeSingle();
  const then = snapRow ? parseSnapshot(snapRow.details) : null;
  if (opts.snapshotId && !then) throw new MagicError("not_found", "That snapshot doesn't exist.");
  if (snapRow && then) {
    const diff = diffSnapshot(then, await currentConfiguration(actor, projectId));
    snapshot = { id: snapRow.id, createdAt: snapRow.created_at, diff };
    const steps = [
      ...diff.domains,
      ...diff.dnsMissing.slice(0, 20).map((r) => `Re-add DNS record ${r.type} ${r.name || "@"} → ${r.value}${r.priority != null ? ` (priority ${r.priority})` : ""}.`),
      ...(diff.envMissing.length ? [`Re-add these settings on Vercel (Magic never stores their values; get them from the provider again): ${diff.envMissing.join(", ")}.`] : []),
      ...(diff.tablesMissing.length ? [`These database tables no longer exist: ${diff.tablesMissing.join(", ")}. Restore the database or recreate them with a migration.`] : []),
    ];
    options.push({
      key: "configuration",
      title: `Return settings to the snapshot from ${snapRow.created_at.slice(0, 10)}`,
      how: steps.length ? "manual" : "unavailable",
      steps: steps.length ? steps : ["Nothing has changed since this snapshot."],
    });
  }
  return { options, snapshot };
}

// ── Point-in-time recovery (approval required) ──────────────────────────────

export async function requestPitrRestore(actor: Actor, projectId: string, input: { targetUnix: number }): Promise<{ approval: ApprovalRow; reused: boolean }> {
  assertWrite(actor);
  requireFeature(actor, "backups");
  await getProject(actor, projectId);
  const db = await dbBackups(actor, projectId);
  if (!db.info || !db.ref) throw new MagicError("validation", db.problem ?? "This website doesn't have a database.");
  const problem = validatePitrTarget(input.targetUnix, db.info);
  if (problem) throw new MagicError("validation", problem);
  const when = new Date(input.targetUnix * 1000).toISOString().replace(".000Z", " UTC").replace("T", " ");
  return requestApproval(actor, {
    projectId,
    action: "supabase.restore_pitr",
    risk: "high",
    summary: `Restore the database ${db.info.name} to ${when}`,
    plan: {
      ref: db.ref,
      target_unix: input.targetUnix,
      steps: [`Restore ${db.info.name} to exactly ${when}.`, "Supabase takes the database offline while it restores; the website's sign-in and data are unavailable until it finishes."],
      warnings: [
        `Everything written to the database after ${when} is permanently lost (new sign-ups, orders, edits).`,
        "This can't be undone from Magic. If unsure, take a configuration snapshot and download a backup with the Supabase CLI first.",
        "Code isn't changed. If newer code depends on newer tables, roll the website back too.",
      ],
    },
  });
}

export async function runApprovedPitr(actor: Actor, approval: ApprovalRow): Promise<{ ref: string; target: number }> {
  if (!approval.project_id) throw new MagicError("validation", "This approval isn't linked to a website.");
  const db = await databaseAccess(actor, approval.project_id);
  const target = Number(approval.plan.target_unix);
  if (!db || approval.plan.ref !== db.ref) throw new MagicError("validation", "The website's database changed since this was requested. Nothing was changed; ask again.");
  const { data } = await supabaseRequest<unknown>(db.token, "GET", `/v1/projects/${db.ref}/database/backups`, { retries: 1 });
  const problem = validatePitrTarget(target, parseDbBackups(data, null));
  if (problem) throw new MagicError("validation", `${problem} Nothing was changed.`);
  try {
    await supabaseRequest(db.token, "POST", `/v1/projects/${db.ref}/database/backups/restore-pitr`, { body: { recovery_time_target_unix: target } });
  } catch (e) {
    throw new MagicError("validation", `Supabase didn't start the restore: ${safeErrorMessage(e)}`.slice(0, 300));
  }
  await audit({
    accountId: actor.accountId,
    projectId: approval.project_id,
    actorType: actor.via,
    actorUserId: actor.userId,
    action: "supabase.restore_pitr",
    summary: `Asked Supabase to restore ${db.name} to ${new Date(target * 1000).toISOString()}`,
    details: { ref: db.ref, target_unix: target, approval_id: approval.id },
  });
  return { ref: db.ref, target };
}
