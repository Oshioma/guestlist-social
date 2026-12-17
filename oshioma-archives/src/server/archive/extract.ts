import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { walkArchive, isUnsafePath, type WalkLimits } from "./walk.js";

// Parts of the home directory that are private or not part of the website.
// Mail, mailbox passwords, SSH keys, SSL keys and cPanel internals never leave the archive.
const EXCLUDED_HOMEDIR = [
  "mail", "etc", ".ssh", ".gnupg", ".cpanel", ".trash", "ssl", "tmp", "logs", "access-logs", ".htpasswds",
  ".cphorde", ".spamassassin", ".cagefs", ".lastlogin", ".bash_history", ".mysql_history", ".my.cnf",
  ".pki", ".subaccounts", ".contactemail", ".koality", ".wp-toolkit", "perl5", ".cl.selector",
];

export interface ExtractResult {
  files: number;
  bytes: number;
  skippedUnsafe: number;
  skippedLinks: number;
  skippedPrivate: number;
}

/** Map an archive path to where it goes under the extraction folder, or null to skip. */
export function extractTarget(rel: string): { kind: "files" | "databases"; sub: string } | "private" | null {
  if (rel.startsWith("homedir/")) {
    const sub = rel.slice("homedir/".length);
    const top = sub.split("/")[0];
    if (!sub || EXCLUDED_HOMEDIR.includes(top)) return "private";
    return { kind: "files", sub };
  }
  const db = rel.match(/^(mysql|psql)\/([^/]+\.(sql|dump))$/);
  if (db) return { kind: "databases", sub: db[2] };
  return null;
}

/**
 * Safely extract the website files and database dumps of a cPanel archive.
 * - Paths are re-validated and must resolve inside the destination.
 * - Symlinks, hard links and devices are never created.
 * - Files are written without execute permission.
 * - Writes go to "<dest>.partial" and are renamed into place only on success.
 */
export async function safeExtract(
  archive: string,
  dest: string,
  opts: { limits?: Partial<WalkLimits>; signal?: AbortSignal; onProgress?: (r: number, t: number) => void } = {},
): Promise<ExtractResult> {
  const tmp = `${dest}.partial`;
  fs.rmSync(tmp, { recursive: true, force: true }); // our own leftover from an interrupted extraction
  fs.mkdirSync(tmp, { recursive: true });
  const root = path.resolve(tmp);
  const out: ExtractResult = { files: 0, bytes: 0, skippedUnsafe: 0, skippedLinks: 0, skippedPrivate: 0 };

  const walk = await walkArchive(archive, {
    limits: opts.limits,
    signal: opts.signal,
    onProgress: opts.onProgress,
    onEntry: (e) => {
      if (isUnsafePath(e.rawPath) || isUnsafePath(e.rel)) {
        out.skippedUnsafe++;
        return;
      }
      if (e.type !== "File" && e.type !== "OldFile" && e.type !== "ContiguousFile") {
        if (e.type !== "Directory") out.skippedLinks++;
        return;
      }
      const target = extractTarget(e.rel);
      if (target === "private") {
        out.skippedPrivate++;
        return;
      }
      if (!target) return;
      const full = path.resolve(root, target.kind, target.sub);
      if (!full.startsWith(root + path.sep)) {
        out.skippedUnsafe++;
        return;
      }
      // Refuse to write through any existing symlink (defence in depth; we never create them).
      let parent = path.dirname(full);
      fs.mkdirSync(parent, { recursive: true });
      while (parent.startsWith(root) && parent !== root) {
        if (fs.lstatSync(parent).isSymbolicLink()) {
          out.skippedUnsafe++;
          return;
        }
        parent = path.dirname(parent);
      }
      e.claim();
      out.files++;
      out.bytes += e.size;
      return pipeline(e.stream as unknown as NodeJS.ReadableStream, fs.createWriteStream(full, { mode: 0o644, flags: "w" }));
    },
  });

  if (!walk.gzipOk || !walk.tarOk || walk.limitError) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw new Error(walk.limitError ?? walk.gzipError ?? walk.tarError ?? "Archive could not be read");
  }
  fs.rmSync(dest, { recursive: true, force: true }); // replace our previous extraction, never the original archive
  fs.renameSync(tmp, dest);
  return out;
}
