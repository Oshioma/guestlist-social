import fs from "node:fs";
import { DIRS } from "./config.js";
import { getDb, listAccounts } from "./db.js";
import { activeJob, isPaused, queuedCount } from "./jobs.js";
import { automationState } from "./browser/automation.js";
import { browserState } from "./browser/session.js";
import { listUnmatched } from "./watcher.js";
import type { Account, Summary } from "../shared/types.js";

export const isVerified = (a: Account) => a.verifyStatus === "verified" || a.verifyStatus === "warning";
export const isFailed = (a: Account) =>
  a.backupStatus === "failed" || a.downloadStatus === "failed" || a.verifyStatus === "failed";

export function freeBytes(dir: string): number | null {
  try {
    const s = fs.statfsSync(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

export function computeSummary(): Summary {
  const accounts = listAccounts();
  const total = accounts.length;
  const totalStorage = accounts.reduce((s, a) => s + (a.diskUsedBytes ?? 0), 0);
  const verified = accounts.filter(isVerified);
  const failed = accounts.filter(isFailed);
  const needsCheck = accounts.filter((a) => a.backupStatus === "needs_check" || a.backupStatus === "generation_started");
  const backedUp = accounts.filter((a) => a.downloadStatus === "downloaded");
  const pending = accounts.filter((a) => !isVerified(a) && !isFailed(a) && a.backupStatus !== "skipped");

  // Throughput from finished accounts: archive bytes per second of elapsed account time.
  const rows = getDb()
    .prepare(
      `SELECT a.started_at, a.completed_at, SUM(ar.size_bytes) AS bytes FROM accounts a
       JOIN archives ar ON ar.account_id = a.id
       WHERE a.started_at IS NOT NULL AND a.completed_at IS NOT NULL AND ar.status IN ('verified','warning')
       GROUP BY a.id`,
    )
    .all() as { started_at: string; completed_at: string; bytes: number }[];
  let bytes = 0;
  let secs = 0;
  for (const r of rows) {
    const d = (Date.parse(r.completed_at) - Date.parse(r.started_at)) / 1000;
    if (d > 0) {
      bytes += Number(r.bytes);
      secs += d;
    }
  }
  const throughput = secs > 0 ? bytes / secs : null;
  const remainingBytes = accounts.filter((a) => !isVerified(a) && a.backupStatus !== "skipped").reduce((s, a) => s + (a.diskUsedBytes ?? 0), 0);
  // Each account also has fixed overhead (generation, navigation); assume ~2 minutes.
  const remainingAccounts = pending.length;
  const eta = throughput ? remainingBytes / throughput + remainingAccounts * 120 : null;

  const free = freeBytes(DIRS.root);
  const estArchive = totalStorage;
  const estTotal = Math.round(totalStorage * 2.1);

  return {
    totalWebsites: total,
    totalStorageBytes: totalStorage,
    backedUp: backedUp.length,
    pending: pending.length,
    failed: failed.length,
    needsCheck: needsCheck.length,
    verified: verified.length,
    warnings: accounts.filter((a) => a.verifyStatus === "warning").length,
    progressPct: total ? (verified.length / total) * 100 : 0,
    etaSeconds: total && verified.length === total ? 0 : eta,
    throughputBytesPerSec: throughput,
    storage: {
      archiveRoot: DIRS.root,
      estimatedArchiveBytes: estArchive,
      estimatedTotalWithExtractionBytes: estTotal,
      freeBytes: free,
      sufficient: free === null ? null : free > estTotal,
    },
    quotaAlerts: {
      near: accounts.filter((a) => a.quotaState === "near").length,
      over: accounts.filter((a) => a.quotaState === "over").length,
    },
    queuePaused: isPaused(),
    activeJob: activeJob(),
    queuedJobs: queuedCount(),
    automation: automationState(),
    browser: browserState(),
    unmatchedDownloads: listUnmatched().length,
  };
}
