import fs from "node:fs";
import path from "node:path";
import { getAccountByUsername, getDb, getSettings, logEvent } from "./db.js";
import { enqueue } from "./jobs.js";
import type { UnmatchedDownload } from "../shared/types.js";

/**
 * Watches the designated downloads folder (polling — reliable on every filesystem)
 * for cPanel backup archives, waits until each file has stopped growing, matches it to
 * an account by the username in its name, and queues it to be stored and verified.
 * Files are only read, never modified or deleted.
 */

const BACKUP_NAME = /^(?:backup-[\d.]+_[\d-]+_|cpmove-)([a-z0-9][a-z0-9_.-]*?)\.(?:tar\.gz|tgz)$/i;
const IN_PROGRESS_SUFFIXES = [".crdownload", ".download", ".part", ".partial", ".oa-part", ".tmp"];

export function usernameFromFileName(name: string): string | null {
  const m = path.basename(name).match(BACKUP_NAME);
  return m ? m[1].toLowerCase() : null;
}

const pendingSizes = new Map<string, { size: number; mtimeMs: number; stableCount: number }>();
const unmatched = new Map<string, UnmatchedDownload>();
let timer: NodeJS.Timeout | null = null;

export function listUnmatched(): UnmatchedDownload[] {
  return [...unmatched.values()].filter((u) => fs.existsSync(u.path));
}

function seen(p: string, size: number, mtimeMs: number): boolean {
  return !!getDb().prepare("SELECT 1 FROM seen_files WHERE path = ? AND size_bytes = ? AND mtime_ms = ?").get(p, size, Math.floor(mtimeMs));
}

function markSeen(p: string, size: number, mtimeMs: number, outcome: string) {
  getDb()
    .prepare("INSERT OR REPLACE INTO seen_files (path, size_bytes, mtime_ms, outcome) VALUES (?, ?, ?, ?)")
    .run(p, size, Math.floor(mtimeMs), outcome);
}

/** One scan of the watch folder. `requiredStablePolls` = how many unchanged polls before ingesting. */
export function scanOnce(requiredStablePolls = 2): { queued: number; unmatched: number } {
  const folder = getSettings().watchFolder;
  let queued = 0;
  if (!folder || !fs.existsSync(folder)) return { queued, unmatched: unmatched.size };
  let names: string[];
  try {
    names = fs.readdirSync(folder);
  } catch {
    return { queued, unmatched: unmatched.size };
  }
  const nameSet = new Set(names);
  for (const name of names) {
    if (!/\.(tar\.gz|tgz)$/i.test(name)) continue;
    if (IN_PROGRESS_SUFFIXES.some((s) => nameSet.has(name + s))) continue; // browser still writing
    const full = path.join(folder, name);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (!st.isFile()) continue; // ignore symlinks and directories
    if (seen(full, st.size, st.mtimeMs)) continue;

    const prev = pendingSizes.get(full);
    if (!prev || prev.size !== st.size || prev.mtimeMs !== st.mtimeMs) {
      pendingSizes.set(full, { size: st.size, mtimeMs: st.mtimeMs, stableCount: 0 });
      if (requiredStablePolls > 0) continue;
    }
    const entry = pendingSizes.get(full)!;
    entry.stableCount++;
    if (entry.stableCount < requiredStablePolls) continue;
    pendingSizes.delete(full);

    const username = usernameFromFileName(name);
    const account = username ? getAccountByUsername(username) : null;
    if (!account) {
      unmatched.set(full, { path: full, fileName: name, sizeBytes: st.size, guessedUsername: username });
      continue;
    }
    markSeen(full, st.size, st.mtimeMs, `queued:${account.id}`);
    unmatched.delete(full);
    enqueue("ingest", account.id, null, { sourcePath: full });
    logEvent(account.id, "info", `Detected download ${name}; queued for storage and verification.`);
    queued++;
  }
  return { queued, unmatched: unmatched.size };
}

/** Manually assign an unmatched download to an account. Only files the watcher found are accepted. */
export function assignUnmatched(filePath: string, accountId: number): void {
  const u = unmatched.get(filePath);
  if (!u) throw new Error("That file is not in the list of unmatched downloads.");
  const st = fs.lstatSync(u.path);
  markSeen(u.path, st.size, st.mtimeMs, `assigned:${accountId}`);
  unmatched.delete(filePath);
  enqueue("ingest", accountId, null, { sourcePath: u.path });
  logEvent(accountId, "info", `Assigned download ${u.fileName} to this account.`);
}

export function startWatcher(intervalMs = 3000) {
  if (timer) return;
  timer = setInterval(() => {
    try {
      scanOnce();
    } catch (e) {
      console.error("watcher:", (e as Error).message);
    }
  }, intervalMs);
}

export function stopWatcher() {
  if (timer) clearInterval(timer);
  timer = null;
}
