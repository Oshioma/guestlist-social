import { DatabaseSync } from "node:sqlite";
import type {
  Account,
  ArchiveRecord,
  BackupStatus,
  DownloadStatus,
  EventEntry,
  Job,
  Settings,
  VerifyStatus,
} from "../shared/types.js";
import { quotaState } from "../shared/units.js";
import { DB_PATH, DEFAULT_WATCH_FOLDER } from "./config.js";

let db: DatabaseSync;

export function openDb(file = DB_PATH): DatabaseSync {
  db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      domain TEXT NOT NULL,
      ip TEXT,
      created_at TEXT,
      created_raw TEXT,
      disk_used_bytes INTEGER,
      disk_quota_bytes INTEGER,
      suspended INTEGER NOT NULL DEFAULT 0,
      plan TEXT,
      owner TEXT,
      backup_status TEXT NOT NULL DEFAULT 'pending',
      download_status TEXT NOT NULL DEFAULT 'pending',
      verify_status TEXT NOT NULL DEFAULT 'pending',
      is_test INTEGER NOT NULL DEFAULT 0,
      manual_done INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      started_at TEXT,
      completed_at TEXT,
      generation_started_at TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS archives (
      id INTEGER PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id),
      file_name TEXT NOT NULL,
      rel_path TEXT NOT NULL UNIQUE,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT,
      source_sha256 TEXT,
      source_path TEXT,
      ingested_at TEXT NOT NULL,
      gzip_ok INTEGER,
      tar_ok INTEGER,
      checksum_ok INTEGER,
      uncompressed_bytes INTEGER,
      entry_count INTEGER,
      inventory_json TEXT,
      issues_json TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      verified_at TEXT,
      verify_seconds REAL,
      extracted_at TEXT
    );
    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY,
      type TEXT NOT NULL,
      account_id INTEGER,
      archive_id INTEGER,
      status TEXT NOT NULL DEFAULT 'queued',
      progress REAL NOT NULL DEFAULT 0,
      error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY,
      account_id INTEGER,
      at TEXT NOT NULL,
      level TEXT NOT NULL,
      message TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS seen_files (
      path TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      PRIMARY KEY (path, size_bytes, mtime_ms)
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  return db;
}

export function getDb(): DatabaseSync {
  if (!db) throw new Error("database not opened");
  return db;
}

export const now = () => new Date().toISOString();

type Row = Record<string, unknown>;
const bool = (v: unknown) => (v === null || v === undefined ? null : Number(v) === 1);

export function rowToAccount(r: Row): Account {
  const used = (r.disk_used_bytes as number | null) ?? null;
  const quota = (r.disk_quota_bytes as number | null) ?? null;
  return {
    id: Number(r.id),
    username: String(r.username),
    domain: String(r.domain),
    ip: (r.ip as string) ?? null,
    createdAt: (r.created_at as string) ?? null,
    createdRaw: (r.created_raw as string) ?? null,
    diskUsedBytes: used,
    diskQuotaBytes: quota,
    suspended: Number(r.suspended) === 1,
    plan: (r.plan as string) ?? null,
    owner: (r.owner as string) ?? null,
    backupStatus: r.backup_status as BackupStatus,
    downloadStatus: r.download_status as DownloadStatus,
    verifyStatus: r.verify_status as VerifyStatus,
    isTest: Number(r.is_test) === 1,
    manualDone: Number(r.manual_done) === 1,
    lastError: (r.last_error as string) ?? null,
    startedAt: (r.started_at as string) ?? null,
    completedAt: (r.completed_at as string) ?? null,
    updatedAt: String(r.updated_at),
    quotaState: quotaState(used, quota),
  };
}

export function rowToArchive(r: Row): ArchiveRecord {
  return {
    id: Number(r.id),
    accountId: Number(r.account_id),
    fileName: String(r.file_name),
    relPath: String(r.rel_path),
    sizeBytes: Number(r.size_bytes),
    sha256: (r.sha256 as string) ?? null,
    sourcePath: (r.source_path as string) ?? null,
    ingestedAt: String(r.ingested_at),
    gzipOk: bool(r.gzip_ok),
    tarOk: bool(r.tar_ok),
    checksumOk: bool(r.checksum_ok),
    uncompressedBytes: (r.uncompressed_bytes as number) ?? null,
    entryCount: (r.entry_count as number) ?? null,
    inventory: r.inventory_json ? JSON.parse(String(r.inventory_json)) : null,
    issues: r.issues_json ? JSON.parse(String(r.issues_json)) : [],
    status: r.status as ArchiveRecord["status"],
    verifiedAt: (r.verified_at as string) ?? null,
  };
}

export function rowToJob(r: Row, label: string): Job {
  return {
    id: Number(r.id),
    type: r.type as Job["type"],
    accountId: (r.account_id as number) ?? null,
    archiveId: (r.archive_id as number) ?? null,
    status: r.status as Job["status"],
    progress: Number(r.progress),
    error: (r.error as string) ?? null,
    attempts: Number(r.attempts),
    createdAt: String(r.created_at),
    startedAt: (r.started_at as string) ?? null,
    finishedAt: (r.finished_at as string) ?? null,
    label,
  };
}

// ---------- accounts ----------

export function listAccounts(): Account[] {
  return (getDb().prepare("SELECT * FROM accounts ORDER BY domain").all() as Row[]).map(rowToAccount);
}

export function getAccount(id: number): Account | null {
  const r = getDb().prepare("SELECT * FROM accounts WHERE id = ?").get(id) as Row | undefined;
  return r ? rowToAccount(r) : null;
}

export function getAccountByUsername(username: string): Account | null {
  const r = getDb().prepare("SELECT * FROM accounts WHERE username = ? COLLATE NOCASE").get(username) as Row | undefined;
  return r ? rowToAccount(r) : null;
}

const ACCOUNT_COLUMNS: Record<string, string> = {
  backupStatus: "backup_status",
  downloadStatus: "download_status",
  verifyStatus: "verify_status",
  isTest: "is_test",
  manualDone: "manual_done",
  lastError: "last_error",
  startedAt: "started_at",
  completedAt: "completed_at",
  generationStartedAt: "generation_started_at",
};

export function updateAccount(
  id: number,
  patch: Partial<{
    backupStatus: BackupStatus;
    downloadStatus: DownloadStatus;
    verifyStatus: VerifyStatus;
    isTest: boolean;
    manualDone: boolean;
    lastError: string | null;
    startedAt: string | null;
    completedAt: string | null;
    generationStartedAt: string | null;
  }>,
): void {
  const sets: string[] = [];
  const vals: (string | number | null)[] = [];
  for (const [k, v] of Object.entries(patch)) {
    const col = ACCOUNT_COLUMNS[k];
    if (!col) continue;
    sets.push(`${col} = ?`);
    vals.push(typeof v === "boolean" ? (v ? 1 : 0) : (v as string | null));
  }
  if (!sets.length) return;
  sets.push("updated_at = ?");
  vals.push(now());
  getDb()
    .prepare(`UPDATE accounts SET ${sets.join(", ")} WHERE id = ?`)
    .run(...vals, id);
}

export function getGenerationStartedAt(id: number): string | null {
  const r = getDb().prepare("SELECT generation_started_at FROM accounts WHERE id = ?").get(id) as Row | undefined;
  return (r?.generation_started_at as string) ?? null;
}

// ---------- archives ----------

export function archivesForAccount(accountId: number): ArchiveRecord[] {
  return (
    getDb().prepare("SELECT * FROM archives WHERE account_id = ? ORDER BY ingested_at DESC").all(accountId) as Row[]
  ).map(rowToArchive);
}

export function getArchive(id: number): (ArchiveRecord & { sourceSha256: string | null }) | null {
  const r = getDb().prepare("SELECT * FROM archives WHERE id = ?").get(id) as Row | undefined;
  return r ? { ...rowToArchive(r), sourceSha256: (r.source_sha256 as string) ?? null } : null;
}

export function listArchives(): ArchiveRecord[] {
  return (getDb().prepare("SELECT * FROM archives ORDER BY ingested_at").all() as Row[]).map(rowToArchive);
}

// ---------- events ----------

export function logEvent(accountId: number | null, level: EventEntry["level"], message: string): void {
  getDb().prepare("INSERT INTO events (account_id, at, level, message) VALUES (?, ?, ?, ?)").run(accountId, now(), level, message);
}

export function listEvents(accountId?: number, limit = 100): EventEntry[] {
  const rows = (
    accountId
      ? getDb().prepare("SELECT * FROM events WHERE account_id = ? ORDER BY id DESC LIMIT ?").all(accountId, limit)
      : getDb().prepare("SELECT * FROM events ORDER BY id DESC LIMIT ?").all(limit)
  ) as Row[];
  return rows.map((r) => ({
    id: Number(r.id),
    accountId: (r.account_id as number) ?? null,
    at: String(r.at),
    level: r.level as EventEntry["level"],
    message: String(r.message),
  }));
}

// ---------- settings ----------

export const DEFAULT_SETTINGS: Settings = {
  whmUrl: "",
  watchFolder: DEFAULT_WATCH_FOLDER,
  copyMode: "copy",
  maxUncompressedGiB: 500,
  maxEntries: 10_000_000,
  backupTimeoutMinutes: 360,
};

export function getSetting<T>(key: string, fallback: T): T {
  const r = getDb().prepare("SELECT value FROM settings WHERE key = ?").get(key) as Row | undefined;
  if (!r) return fallback;
  try {
    return JSON.parse(String(r.value)) as T;
  } catch {
    return fallback;
  }
}

export function setSetting(key: string, value: unknown): void {
  getDb()
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(key, JSON.stringify(value));
}

export function getSettings(): Settings {
  return { ...DEFAULT_SETTINGS, ...getSetting<Partial<Settings>>("app_settings", {}) };
}

export function saveSettings(patch: Partial<Settings>): Settings {
  const next = { ...getSettings(), ...patch };
  setSetting("app_settings", next);
  return next;
}
