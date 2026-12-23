import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { APP_VERSION, DIRS } from "../config.js";
import { archivesForAccount, getAccount, getDb, logEvent, now, updateAccount } from "../db.js";
import type { Account } from "../../shared/types.js";

/** Folder name for a domain: lowercase, only [a-z0-9.-]. */
export function domainFolderName(domain: string): string {
  const clean = domain.toLowerCase().replace(/[^a-z0-9.-]/g, "_").replace(/^\.+/, "");
  return clean || "unknown-domain";
}

export function domainDir(account: Account): string {
  return path.join(DIRS.originals, domainFolderName(account.domain));
}

/** Only plain file names are allowed into the archive tree. */
export function safeFileName(name: string): string {
  const base = path.basename(name).replace(/[^A-Za-z0-9._-]/g, "_");
  return base.replace(/^\.+/, "") || "backup.tar.gz";
}

export async function sha256File(file: string, signal?: AbortSignal): Promise<string> {
  const hash = crypto.createHash("sha256");
  await pipeline(fs.createReadStream(file), async function* (src) {
    for await (const chunk of src) {
      if (signal?.aborted) throw new Error("aborted");
      hash.update(chunk as Buffer);
    }
  });
  return hash.digest("hex");
}

/**
 * Bring a downloaded archive into "Original Backups/<domain>/".
 * - copy (default): stream-copy while hashing the source; the source is left in place.
 * - move: rename when on the same volume (falls back to copy).
 * The stored file is made read-only. Returns the archive id.
 */
export async function ingestArchive(
  accountId: number,
  sourcePath: string,
  opts: { mode: "copy" | "move"; signal?: AbortSignal; onProgress?: (done: number, total: number) => void },
): Promise<number> {
  const account = getAccount(accountId);
  if (!account) throw new Error(`Unknown account ${accountId}`);
  const stat = fs.statSync(sourcePath);
  if (!stat.isFile()) throw new Error(`${sourcePath} is not a file`);
  const dir = domainDir(account);
  fs.mkdirSync(dir, { recursive: true });

  let fileName = safeFileName(sourcePath);
  let dest = path.join(dir, fileName);
  const relOf = (p: string) => path.relative(DIRS.root, p);

  // Already ingested? (same name, same size) -> reuse the existing record.
  const existing = getDb().prepare("SELECT id, size_bytes FROM archives WHERE rel_path = ?").get(relOf(dest)) as
    | { id: number; size_bytes: number }
    | undefined;
  if (existing && Number(existing.size_bytes) === stat.size && fs.existsSync(dest)) {
    logEvent(accountId, "info", `${fileName} is already in the archive; not copied again.`);
    return Number(existing.id);
  }
  let n = 2;
  while (fs.existsSync(dest)) {
    fileName = safeFileName(sourcePath).replace(/(\.tar\.gz|\.tgz)?$/, (ext) => `-${n}${ext}`);
    dest = path.join(dir, fileName);
    n++;
  }

  const partial = dest + ".partial";
  updateAccount(accountId, { downloadStatus: "downloading" });
  let sourceSha: string;

  if (opts.mode === "move") {
    sourceSha = await sha256File(sourcePath, opts.signal);
    try {
      fs.renameSync(sourcePath, dest);
    } catch {
      sourceSha = await copyWithHash(sourcePath, partial, stat.size, opts);
      fs.renameSync(partial, dest);
    }
  } else {
    sourceSha = await copyWithHash(sourcePath, partial, stat.size, opts);
    fs.renameSync(partial, dest);
  }
  fs.chmodSync(dest, 0o444); // originals are read-only from here on

  const res = getDb()
    .prepare(
      `INSERT INTO archives (account_id, file_name, rel_path, size_bytes, source_sha256, source_path, ingested_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
    )
    .run(accountId, fileName, relOf(dest), stat.size, sourceSha, sourcePath, now());
  // A downloaded archive proves the server-side backup was generated.
  const generated = ["pending", "in_progress", "generation_started", "needs_check", "failed"].includes(account.backupStatus);
  updateAccount(accountId, { downloadStatus: "downloaded", lastError: null, ...(generated ? { backupStatus: "generated" as const } : {}) });
  logEvent(accountId, "success", `Stored ${fileName} (${(stat.size / 1024 / 1024).toFixed(1)} MB) in Original Backups/${path.basename(dir)}.`);
  writeDomainMetadata(accountId);
  return Number(res.lastInsertRowid);
}

async function copyWithHash(
  src: string,
  partial: string,
  total: number,
  opts: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void },
): Promise<string> {
  const hash = crypto.createHash("sha256");
  let done = 0;
  let last = 0;
  const tap = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hash.update(chunk);
      done += chunk.length;
      const t = Date.now();
      if (opts.onProgress && t - last > 250) {
        last = t;
        opts.onProgress(done, total);
      }
      cb(null, chunk);
    },
  });
  try {
    await pipeline(fs.createReadStream(src), tap, fs.createWriteStream(partial, { flags: "wx" }), { signal: opts.signal });
  } catch (e) {
    fs.rmSync(partial, { force: true });
    throw e;
  }
  return hash.digest("hex");
}

/** (Re)write metadata.json and checksum.sha256 for an account's domain folder. */
export function writeDomainMetadata(accountId: number): void {
  const account = getAccount(accountId);
  if (!account) return;
  const dir = domainDir(account);
  fs.mkdirSync(dir, { recursive: true });
  const archives = archivesForAccount(accountId);
  const meta = {
    generatedBy: `Oshioma Archives ${APP_VERSION}`,
    updatedAt: now(),
    account: {
      domain: account.domain,
      username: account.username,
      ip: account.ip,
      createdAt: account.createdAt,
      diskUsedBytes: account.diskUsedBytes,
      diskQuotaBytes: account.diskQuotaBytes,
      suspended: account.suspended,
      plan: account.plan,
    },
    archives: archives.map((a) => ({
      fileName: a.fileName,
      sizeBytes: a.sizeBytes,
      sha256: a.sha256,
      ingestedAt: a.ingestedAt,
      originalDownloadPath: a.sourcePath,
      verification: {
        status: a.status,
        verifiedAt: a.verifiedAt,
        gzipIntegrity: a.gzipOk,
        tarReadable: a.tarOk,
        checksumMatchesCopy: a.checksumOk,
        uncompressedBytes: a.uncompressedBytes,
        entryCount: a.entryCount,
        components: a.inventory?.components ?? null,
        techHints: a.inventory?.techHints ?? [],
        issues: a.issues,
      },
      restoration: "not attempted — archive integrity is not the same as a tested restore",
    })),
  };
  writeAtomic(path.join(dir, "metadata.json"), JSON.stringify(meta, null, 2) + "\n");
  const lines = archives.filter((a) => a.sha256).map((a) => `${a.sha256}  ${a.fileName}`);
  if (lines.length) writeAtomic(path.join(dir, "checksum.sha256"), lines.join("\n") + "\n");
}

function writeAtomic(file: string, text: string) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** Remove our own half-written temp files left by an interrupted run. Never touches finished archives. */
export function cleanupPartials(): number {
  let removed = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 3 || !fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p, depth + 1);
      else if (ent.isFile() && (ent.name.endsWith(".partial") || ent.name.endsWith(".oa-part"))) {
        fs.rmSync(p, { force: true });
        removed++;
      }
    }
  };
  walk(DIRS.originals, 0);
  return removed;
}
