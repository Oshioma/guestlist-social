import fs from "node:fs";
import path from "node:path";
import { DIRS } from "./config.js";
import {
  getAccount,
  getArchive,
  getDb,
  getSetting,
  getSettings,
  logEvent,
  now,
  rowToJob,
  setSetting,
  updateAccount,
} from "./db.js";
import type { Job } from "../shared/types.js";
import { ingestArchive, writeDomainMetadata, cleanupPartials, domainFolderName } from "./archive/storage.js";
import { verifyArchive } from "./archive/verify.js";
import { safeExtract } from "./archive/extract.js";
import { AbortedError } from "./archive/walk.js";

/**
 * A persistent, single-worker job queue. One heavy I/O job at a time.
 * - Pause: the running job is aborted cleanly and goes back to "queued".
 * - Crash/quit: on next start, "running" jobs are re-queued (all jobs are idempotent).
 */

type Payload = { sourcePath?: string; mode?: "copy" | "move"; deleteSourceAfter?: boolean };

let paused = false;
let running: { id: number; controller: AbortController } | null = null;
let timer: NodeJS.Timeout | null = null;
const listeners = new Set<(jobId: number, status: string) => void>();

export function onJobFinished(fn: (jobId: number, status: string) => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function label(type: string, accountId: number | null): string {
  const acc = accountId ? getAccount(accountId) : null;
  const what = type === "ingest" ? "Store archive" : type === "verify" ? "Verify archive" : "Extract website";
  return acc ? `${what} · ${acc.domain}` : what;
}

export function listJobs(limit = 50): Job[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM jobs ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END, id DESC LIMIT ?`,
    )
    .all(limit) as Record<string, unknown>[];
  return rows.map((r) => rowToJob(r, label(String(r.type), (r.account_id as number) ?? null)));
}

export function getJob(id: number): Job | null {
  const r = getDb().prepare("SELECT * FROM jobs WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  return r ? rowToJob(r, label(String(r.type), (r.account_id as number) ?? null)) : null;
}

export function enqueue(type: Job["type"], accountId: number | null, archiveId: number | null, payload: Payload = {}): number {
  // Don't queue a duplicate of something already waiting.
  const dup = getDb()
    .prepare(
      `SELECT id FROM jobs WHERE type = ? AND IFNULL(account_id,0) = IFNULL(?,0) AND IFNULL(archive_id,0) = IFNULL(?,0)
       AND IFNULL(payload_json,'') = ? AND status IN ('queued','running')`,
    )
    .get(type, accountId, archiveId, JSON.stringify(payload)) as { id: number } | undefined;
  if (dup) return Number(dup.id);
  const r = getDb()
    .prepare("INSERT INTO jobs (type, account_id, archive_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(type, accountId, archiveId, JSON.stringify(payload), now());
  kick();
  return Number(r.lastInsertRowid);
}

export function isPaused() {
  return paused;
}

export function pauseQueue() {
  paused = true;
  setSetting("queue_paused", true);
  if (running) running.controller.abort();
  logEvent(null, "info", "Processing paused.");
}

export function resumeQueue() {
  paused = false;
  setSetting("queue_paused", false);
  logEvent(null, "info", "Processing resumed.");
  kick();
}

export function retryJob(id: number) {
  getDb().prepare("UPDATE jobs SET status = 'queued', error = NULL, progress = 0 WHERE id = ? AND status IN ('failed','cancelled')").run(id);
  kick();
}

export function cancelJob(id: number) {
  getDb().prepare("UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE id = ? AND status = 'queued'").run(now(), id);
}

export function activeJob(): Job | null {
  return running ? getJob(running.id) : null;
}

export function queuedCount(): number {
  return Number((getDb().prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'queued'").get() as { n: number }).n);
}

/** Called once at startup: recover from an interrupted session. */
export function recoverQueue() {
  paused = getSetting("queue_paused", false);
  const removed = cleanupPartials();
  const r = getDb().prepare("UPDATE jobs SET status = 'queued', progress = 0 WHERE status = 'running'").run();
  if (Number(r.changes) > 0 || removed > 0) {
    logEvent(null, "warn", `Recovered after interruption: ${r.changes} job(s) re-queued, ${removed} incomplete temp file(s) cleaned up.`);
  }
  // Accounts stuck mid-download/verify without a job are reset so they can be picked up again.
  getDb().prepare(`UPDATE accounts SET verify_status = 'pending' WHERE verify_status = 'verifying'`).run();
  getDb().prepare(`UPDATE archives SET status = 'pending' WHERE status = 'verifying'`).run();
  getDb()
    .prepare(
      `UPDATE accounts SET download_status = 'pending' WHERE download_status = 'downloading'
       AND id NOT IN (SELECT account_id FROM jobs WHERE type='ingest' AND status='queued' AND account_id IS NOT NULL)`,
    )
    .run();
  kick();
}

export function kick() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    void runNext();
  }, 10);
}

function setProgress(id: number, p: number) {
  getDb().prepare("UPDATE jobs SET progress = ? WHERE id = ?").run(Math.max(0, Math.min(1, p)), id);
}

async function runNext(): Promise<void> {
  if (paused || running) return;
  const row = getDb().prepare("SELECT * FROM jobs WHERE status = 'queued' ORDER BY id LIMIT 1").get() as
    | Record<string, unknown>
    | undefined;
  if (!row) return;
  const id = Number(row.id);
  const controller = new AbortController();
  running = { id, controller };
  getDb().prepare("UPDATE jobs SET status = 'running', started_at = ?, attempts = attempts + 1, error = NULL WHERE id = ?").run(now(), id);
  let status = "done";
  try {
    await execute(row, controller.signal, (p) => setProgress(id, p));
    getDb().prepare("UPDATE jobs SET status = 'done', progress = 1, finished_at = ? WHERE id = ?").run(now(), id);
  } catch (e) {
    if (e instanceof AbortedError || controller.signal.aborted) {
      status = "queued";
      getDb().prepare("UPDATE jobs SET status = 'queued', progress = 0 WHERE id = ?").run(id);
      resetAfterAbort(row);
    } else {
      status = "failed";
      const msg = (e as Error).message;
      getDb().prepare("UPDATE jobs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?").run(msg, now(), id);
      const accountId = (row.account_id as number) ?? null;
      if (accountId) {
        logEvent(accountId, "error", `${label(String(row.type), accountId)} failed: ${msg}`);
        updateAccount(accountId, { lastError: msg, ...(row.type === "ingest" ? { downloadStatus: "failed" as const } : {}) });
      }
    }
  } finally {
    running = null;
    for (const fn of listeners) fn(id, status);
    kick();
  }
}

function resetAfterAbort(row: Record<string, unknown>) {
  const accountId = (row.account_id as number) ?? null;
  if (row.type === "verify" && row.archive_id) {
    getDb().prepare("UPDATE archives SET status = 'pending' WHERE id = ?").run(row.archive_id as number);
    if (accountId) updateAccount(accountId, { verifyStatus: "pending" });
  }
  if (row.type === "ingest" && accountId) updateAccount(accountId, { downloadStatus: "pending" });
}

async function execute(row: Record<string, unknown>, signal: AbortSignal, progress: (p: number) => void) {
  const type = String(row.type);
  const payload = JSON.parse(String(row.payload_json || "{}")) as Payload;
  const accountId = (row.account_id as number) ?? null;
  const settings = getSettings();
  const limits = {
    maxUncompressedBytes: settings.maxUncompressedGiB * 1024 ** 3,
    maxEntries: settings.maxEntries,
  };

  if (type === "ingest") {
    if (!accountId || !payload.sourcePath) throw new Error("ingest job missing account or file");
    if (!fs.existsSync(payload.sourcePath)) throw new Error(`File no longer exists: ${payload.sourcePath}`);
    const acc = getAccount(accountId);
    if (acc && !acc.startedAt) updateAccount(accountId, { startedAt: now() });
    const archiveId = await ingestArchive(accountId, payload.sourcePath, {
      mode: payload.mode ?? settings.copyMode,
      signal,
      onProgress: (d, t) => progress(t ? d / t : 0),
    });
    enqueue("verify", accountId, archiveId);
    return;
  }

  if (type === "verify") {
    const archive = getArchive(Number(row.archive_id));
    if (!archive) throw new Error("archive record not found");
    const file = path.join(DIRS.root, archive.relPath);
    if (!fs.existsSync(file)) throw new Error(`Archive file is missing: ${archive.relPath}`);
    getDb().prepare("UPDATE archives SET status = 'verifying' WHERE id = ?").run(archive.id);
    updateAccount(archive.accountId, { verifyStatus: "verifying" });
    const t0 = Date.now();
    const out = await verifyArchive(file, {
      expectedSha256: archive.sourceSha256,
      limits,
      signal,
      onProgress: (r, t) => progress(t ? r / t : 0),
      archiveSizeBytes: archive.sizeBytes,
    });
    const secs = (Date.now() - t0) / 1000;
    getDb()
      .prepare(
        `UPDATE archives SET sha256 = ?, gzip_ok = ?, tar_ok = ?, checksum_ok = ?, uncompressed_bytes = ?, entry_count = ?,
         inventory_json = ?, issues_json = ?, status = ?, verified_at = ?, verify_seconds = ? WHERE id = ?`,
      )
      .run(
        out.walk.sha256,
        out.walk.gzipOk ? 1 : 0,
        out.walk.tarOk ? 1 : 0,
        out.checksumOk === null ? null : out.checksumOk ? 1 : 0,
        out.walk.uncompressedBytes,
        out.walk.entries,
        JSON.stringify(out.inventory),
        JSON.stringify(out.issues),
        out.status,
        now(),
        secs,
        archive.id,
      );
    updateAccount(archive.accountId, {
      verifyStatus: out.status,
      completedAt: out.status === "failed" ? null : now(),
      lastError: out.status === "failed" ? out.issues.find((i) => i.severity === "error")?.message ?? "Verification failed" : null,
    });
    const level = out.status === "verified" ? "success" : out.status === "warning" ? "warn" : "error";
    logEvent(
      archive.accountId,
      level,
      out.status === "failed"
        ? `Verification FAILED for ${archive.fileName}: ${out.issues.filter((i) => i.severity === "error").map((i) => i.message).join(" ")}`
        : `Verified ${archive.fileName}: gzip OK, tar OK${out.checksumOk ? ", SHA-256 matches" : ""}, ${out.walk.entries.toLocaleString()} entries${out.status === "warning" ? " — with warnings" : ""}.`,
    );
    writeDomainMetadata(archive.accountId);
    return;
  }

  if (type === "extract") {
    const archive = getArchive(Number(row.archive_id));
    if (!archive) throw new Error("archive record not found");
    if (archive.status === "failed") throw new Error("Refusing to extract an archive that failed verification.");
    const acc = getAccount(archive.accountId);
    if (!acc) throw new Error("account not found");
    const file = path.join(DIRS.root, archive.relPath);
    const dest = path.join(DIRS.extracted, domainFolderName(acc.domain));
    const res = await safeExtract(file, dest, { limits, signal, onProgress: (r, t) => progress(t ? r / t : 0) });
    getDb().prepare("UPDATE archives SET extracted_at = ? WHERE id = ?").run(now(), archive.id);
    logEvent(
      acc.id,
      "success",
      `Extracted ${res.files.toLocaleString()} website/database files to Extracted Websites/${path.basename(dest)} ` +
        `(skipped ${res.skippedPrivate} private, ${res.skippedLinks} links, ${res.skippedUnsafe} unsafe).`,
    );
    return;
  }

  throw new Error(`unknown job type ${type}`);
}
