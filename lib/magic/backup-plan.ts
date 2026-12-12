// Backups and restore planning (Stage 8b), pure.
//
// What Magic can and can't back up, honestly:
//   • Code lives in GitHub (every commit is a restore point) and every Vercel
//     deployment is kept, so "restore the website" = roll back.
//   • The database is backed up by Supabase itself: daily backups on paid
//     plans, point-in-time recovery (PITR) as an add-on, nothing managed on
//     Free. Supabase has no API to start a backup on demand.
//   • Magic's own "configuration snapshot" records everything else needed to
//     rebuild: domains and redirects, DNS records, setting NAMES (never
//     values), the live deployment, the latest commit and the table layout.

import { missingRecords, type DnsRecord } from "./domains";

export type SnapshotPart = { key: "domains" | "dns" | "env" | "production" | "code" | "database"; status: "saved" | "skipped" | "failed"; note: string | null };

export type ConfigSnapshot = {
  version: 1;
  domains: { hostname: string; isCanonical: boolean; redirectTo: string | null }[];
  dns: { apex: string; records: DnsRecord[] } | null;
  env: { key: string; targets: string[]; type: string }[] | null;
  production: { deploymentId: string; createdAt: string | null; url: string | null } | null;
  code: { repository: string; branch: string; commit: string; message: string } | null;
  database: { ref: string; tables: { name: string; columns: number; rls: boolean }[] } | null;
  parts: SnapshotPart[];
};

export function snapshotSummary(s: ConfigSnapshot): string {
  const bits: string[] = [];
  if (s.domains.length) bits.push(`${s.domains.length} domain${s.domains.length === 1 ? "" : "s"}`);
  if (s.dns) bits.push(`${s.dns.records.length} DNS record${s.dns.records.length === 1 ? "" : "s"}`);
  if (s.env) bits.push(`${s.env.length} setting name${s.env.length === 1 ? "" : "s"}`);
  if (s.database) bits.push(`${s.database.tables.length} table${s.database.tables.length === 1 ? "" : "s"}`);
  if (s.code) bits.push(`commit ${s.code.commit}`);
  return bits.length ? `Configuration: ${bits.join(", ")}` : "Configuration snapshot (nothing connected yet)";
}

export function parseSnapshot(v: unknown): ConfigSnapshot | null {
  if (!v || typeof v !== "object" || (v as ConfigSnapshot).version !== 1) return null;
  const s = v as ConfigSnapshot;
  return {
    version: 1,
    domains: Array.isArray(s.domains) ? s.domains : [],
    dns: s.dns && Array.isArray(s.dns.records) ? s.dns : null,
    env: Array.isArray(s.env) ? s.env : null,
    production: s.production ?? null,
    code: s.code ?? null,
    database: s.database && Array.isArray(s.database.tables) ? s.database : null,
    parts: Array.isArray(s.parts) ? s.parts : [],
  };
}

export type SnapshotDiff = {
  domains: string[];
  dnsMissing: DnsRecord[];
  envMissing: string[];
  envAdded: string[];
  tablesMissing: string[];
  productionChanged: boolean;
  codeChanged: boolean;
};

/** What differs between a snapshot and now (only for parts present in both). */
export function diffSnapshot(then: ConfigSnapshot, now: ConfigSnapshot): SnapshotDiff {
  const domains: string[] = [];
  for (const d of then.domains) {
    const cur = now.domains.find((x) => x.hostname === d.hostname);
    if (!cur) domains.push(`${d.hostname} is no longer connected to the website.`);
    else if (cur.isCanonical !== d.isCanonical || cur.redirectTo !== d.redirectTo) {
      domains.push(d.redirectTo ? `${d.hostname} used to redirect to ${d.redirectTo}.` : `${d.hostname} used to be the main address.`);
    }
  }
  const envThen = new Set((then.env ?? []).map((e) => e.key));
  const envNow = new Set((now.env ?? []).map((e) => e.key));
  const both = then.env && now.env;
  const tablesNow = new Set((now.database?.tables ?? []).map((t) => t.name));
  return {
    domains,
    dnsMissing: then.dns && now.dns && then.dns.apex === now.dns.apex ? missingRecords(then.dns.records, now.dns.records) : [],
    envMissing: both ? [...envThen].filter((k) => !envNow.has(k)) : [],
    envAdded: both ? [...envNow].filter((k) => !envThen.has(k)) : [],
    tablesMissing: then.database && now.database ? then.database.tables.map((t) => t.name).filter((n) => !tablesNow.has(n)) : [],
    productionChanged: !!(then.production && now.production && then.production.deploymentId !== now.production.deploymentId),
    codeChanged: !!(then.code && now.code && then.code.commit !== now.code.commit),
  };
}

// ── Database backups (Supabase) ─────────────────────────────────────────────

export type DbBackupInfo = {
  plan: string | null;
  pitrEnabled: boolean;
  backups: { id: string; status: string; insertedAt: string; physical: boolean }[];
  /** Unix seconds; only with PITR. */
  window: { earliest: number; latest: number } | null;
};

export function parseDbBackups(data: unknown, plan: string | null): DbBackupInfo {
  const d = (data ?? {}) as {
    pitr_enabled?: boolean;
    backups?: { id?: unknown; status?: unknown; inserted_at?: unknown; is_physical_backup?: unknown }[];
    physical_backup_data?: { earliest_physical_backup_date_unix?: unknown; latest_physical_backup_date_unix?: unknown } | null;
  };
  const backups = (Array.isArray(d.backups) ? d.backups : [])
    .filter((b) => typeof b.inserted_at === "string")
    .map((b) => ({ id: String(b.id ?? ""), status: String(b.status ?? "UNKNOWN"), insertedAt: b.inserted_at as string, physical: b.is_physical_backup === true }))
    .sort((a, b) => b.insertedAt.localeCompare(a.insertedAt))
    .slice(0, 30);
  const e = Number(d.physical_backup_data?.earliest_physical_backup_date_unix);
  const l = Number(d.physical_backup_data?.latest_physical_backup_date_unix);
  const pitrEnabled = d.pitr_enabled === true;
  return { plan, pitrEnabled, backups, window: pitrEnabled && Number.isFinite(e) && Number.isFinite(l) && e > 0 && l >= e ? { earliest: e, latest: l } : null };
}

export function dbBackupNote(info: DbBackupInfo): string {
  if (info.pitrEnabled) return "Point-in-time recovery is on: the database can be restored to any second in its recovery window.";
  const done = info.backups.filter((b) => b.status === "COMPLETED").length;
  if (done) return `Supabase keeps daily backups (${done} available). Restoring one is done from the Supabase dashboard.`;
  if (info.plan === "free") return "Supabase's Free plan has no managed backups. Download one yourself with the Supabase CLI (supabase db dump), or upgrade to Pro for daily backups.";
  return "Supabase reports no completed backups for this database yet.";
}

/** A PITR target must be inside the window and not in the future. */
export function validatePitrTarget(target: number, info: DbBackupInfo, now = Math.floor(Date.now() / 1000)): string | null {
  if (!info.pitrEnabled || !info.window) return "Point-in-time recovery isn't turned on for this database.";
  if (!Number.isInteger(target)) return "Choose a time to restore to.";
  if (target > now) return "That time is in the future.";
  if (target < info.window.earliest || target > info.window.latest) return "That time is outside the database's recovery window.";
  return null;
}

export type RestoreOption = {
  key: "code" | "database_pitr" | "database_daily" | "database_dump" | "configuration";
  title: string;
  how: "approval" | "manual" | "unavailable";
  steps: string[];
  link?: string | null;
};
