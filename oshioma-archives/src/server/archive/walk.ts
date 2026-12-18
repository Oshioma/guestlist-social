import fs from "node:fs";
import zlib from "node:zlib";
import crypto from "node:crypto";
import path from "node:path";
import { Parser, type ReadEntry } from "tar";

export interface WalkLimits {
  /** Abort when the decompressed stream exceeds this many bytes. */
  maxUncompressedBytes: number;
  /** Abort when the archive holds more than this many entries. */
  maxEntries: number;
  /** Abort when expansion ratio exceeds this, once past ratioFloorBytes decompressed. */
  maxRatio: number;
  ratioFloorBytes: number;
}

export const DEFAULT_LIMITS: WalkLimits = {
  maxUncompressedBytes: 500 * 1024 ** 3,
  maxEntries: 10_000_000,
  maxRatio: 200,
  ratioFloorBytes: 10 * 1024 ** 3,
};

export class LimitError extends Error {
  code = "DECOMPRESSION_LIMIT";
}
export class AbortedError extends Error {
  code = "ABORTED";
}

export interface WalkEntry {
  /** Path as stored in the archive. */
  rawPath: string;
  /** Path relative to the cPanel backup root (e.g. "homedir/public_html/index.html"). */
  rel: string;
  type: string; // File, Directory, SymbolicLink, Link, CharacterDevice, ...
  size: number;
  linkpath: string;
  mode: number;
  mtime: Date | null;
  /** True when the entry came from inside a nested homedir.tar. */
  nested: boolean;
  /** The stream. To read it, call claim() and attach listeners synchronously; otherwise it is drained. */
  stream: ReadEntry;
  claim: () => void;
}

export interface WalkResult {
  sha256: string;
  compressedBytes: number;
  uncompressedBytes: number;
  entries: number;
  gzipOk: boolean;
  gzipError: string | null;
  tarOk: boolean;
  tarError: string | null;
  tarWarnings: string[];
  limitError: string | null;
  rootPrefix: string | null;
}

/**
 * Strip the top-level backup folder ("backup-1.2.2024_10-00-00_user/" or "cpmove-user/")
 * to get a path relative to the account root.
 */
export function relativeToRoot(p: string, root: string | null): string {
  const clean = p.replace(/^\.\//, "");
  if (root && (clean === root || clean.startsWith(root + "/"))) return clean.slice(root.length + 1);
  return clean;
}

function detectRoot(p: string): string | null {
  const first = p.replace(/^\.\//, "").split("/")[0];
  if (/^(backup-|cpmove-)/.test(first)) return first;
  return null;
}

/** Is this path unsafe to write to disk (absolute, traversal, NUL, drive letter)? */
export function isUnsafePath(p: string): boolean {
  if (!p) return true;
  if (p.includes("\0")) return true;
  if (p.startsWith("/") || p.startsWith("\\")) return true;
  if (/^[a-zA-Z]:/.test(p)) return true;
  const parts = p.split(/[\\/]+/);
  return parts.includes("..");
}

/** Does a symlink at `entryPath` pointing to `target` resolve outside the archive root? */
export function symlinkEscapes(entryPath: string, target: string): boolean {
  if (!target) return true;
  if (target.startsWith("/") || /^[a-zA-Z]:/.test(target)) return true;
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(entryPath), target));
  return resolved === ".." || resolved.startsWith("../");
}

/**
 * Stream a .tar.gz exactly once: hash the compressed bytes, check gzip integrity,
 * parse tar headers, enforce decompression limits, and hand each entry to `onEntry`.
 * Nested homedir.tar files (older cPanel formats) are parsed recursively.
 * Never writes anything.
 */
export async function walkArchive(
  file: string,
  opts: {
    limits?: Partial<WalkLimits>;
    signal?: AbortSignal;
    onProgress?: (readBytes: number, totalBytes: number) => void;
    onEntry?: (e: WalkEntry) => void | Promise<void>;
  } = {},
): Promise<WalkResult> {
  const limits = { ...DEFAULT_LIMITS, ...(opts.limits ?? {}) };
  const total = fs.statSync(file).size;
  const hash = crypto.createHash("sha256");
  const result: WalkResult = {
    sha256: "",
    compressedBytes: 0,
    uncompressedBytes: 0,
    entries: 0,
    gzipOk: true,
    gzipError: null,
    tarOk: true,
    tarError: null,
    tarWarnings: [],
    limitError: null,
    rootPrefix: null,
  };

  return new Promise<WalkResult>((resolve, reject) => {
    const input = fs.createReadStream(file, { highWaterMark: 1024 * 1024 });
    const gunzip = zlib.createGunzip();
    let rootPrefix: string | null | undefined;
    let settled = false;
    let lastProgress = 0;
    const pending: Promise<unknown>[] = [];

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      input.destroy();
      gunzip.destroy();
      if (err && (err instanceof AbortedError)) return reject(err);
      result.rootPrefix = rootPrefix ?? null;
      // Drain hashing of anything not yet read so the checksum always covers the whole file.
      if (result.compressedBytes < total) {
        const rest = fs.createReadStream(file, { start: result.compressedBytes });
        rest.on("data", (c) => {
          hash.update(c as Buffer);
          result.compressedBytes += (c as Buffer).length;
        });
        rest.on("error", reject);
        rest.on("end", () => {
          result.sha256 = hash.digest("hex");
          resolve(result);
        });
      } else {
        result.sha256 = hash.digest("hex");
        resolve(result);
      }
    };

    const fail = (kind: "gzip" | "tar" | "limit", message: string) => {
      if (kind === "gzip") {
        result.gzipOk = false;
        result.gzipError = message;
        result.tarOk = false;
        result.tarError = result.tarError ?? "Archive could not be fully decompressed.";
      } else if (kind === "tar") {
        result.tarOk = false;
        result.tarError = message;
      } else {
        result.limitError = message;
      }
      finish();
    };

    const onAbort = () => finish(new AbortedError("Verification paused or cancelled."));
    if (opts.signal) {
      if (opts.signal.aborted) return onAbort();
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    const makeParser = (prefix: string, nested: boolean): Parser => {
      const parser = new Parser({
        strict: false,
        onwarn: (code: string, message: string | Error) => {
          const msg = `${code}: ${message instanceof Error ? message.message : message}`;
          result.tarWarnings.push(msg);
          if (code === "TAR_BAD_ARCHIVE" || code === "TAR_ABORT") {
            result.tarOk = false;
            result.tarError = result.tarError ?? msg;
          }
        },
      } as ConstructorParameters<typeof Parser>[0]);
      parser.on("entry", (entry: ReadEntry) => {
        if (settled) return entry.resume();
        result.entries++;
        if (result.entries > limits.maxEntries) {
          entry.resume();
          return fail("limit", `More than ${limits.maxEntries.toLocaleString()} entries — stopped as a possible decompression bomb.`);
        }
        const rawPath = String(entry.path);
        if (!nested && rootPrefix === undefined) rootPrefix = detectRoot(rawPath);
        const rel = prefix + relativeToRoot(rawPath, nested ? null : rootPrefix ?? null);

        if (!nested && rel === "homedir.tar" && entry.type === "File") {
          const inner = makeParser("homedir/", true);
          const done = new Promise<void>((res) => {
            inner.on("end", () => res());
            inner.on("close", () => res());
            inner.on("error", (e: Error) => {
              result.tarWarnings.push(`nested homedir.tar: ${e.message}`);
              res();
            });
          });
          pending.push(done);
          entry.pipe(inner as unknown as NodeJS.WritableStream);
          const p = opts.onEntry?.({
            rawPath, rel, type: entry.type, size: entry.size ?? 0, linkpath: String(entry.linkpath ?? ""),
            mode: entry.mode ?? 0, mtime: entry.mtime ?? null, nested, stream: entry, claim: () => {},
          });
          if (p) pending.push(p);
          return;
        }

        let claimed = false;
        const we: WalkEntry = {
          rawPath,
          rel,
          type: String(entry.type),
          size: entry.size ?? 0,
          linkpath: String(entry.linkpath ?? ""),
          mode: entry.mode ?? 0,
          mtime: entry.mtime ?? null,
          nested,
          stream: entry,
          claim: () => {
            claimed = true;
          },
        };
        let r: void | Promise<void> | undefined;
        try {
          r = opts.onEntry?.(we);
        } catch (e) {
          result.tarWarnings.push(`handler: ${(e as Error).message}`);
        }
        if (r && typeof (r as Promise<void>).then === "function") {
          pending.push((r as Promise<void>).catch((e) => result.tarWarnings.push(`handler: ${(e as Error).message}`)));
        }
        // If nobody claimed the entry, drain it so parsing continues.
        if (!claimed) entry.resume();
      });
      return parser;
    };

    const parser = makeParser("", false);

    input.on("data", (chunk) => {
      const b = chunk as Buffer;
      hash.update(b);
      result.compressedBytes += b.length;
      const t = Date.now();
      if (opts.onProgress && t - lastProgress > 250) {
        lastProgress = t;
        opts.onProgress(result.compressedBytes, total);
      }
    });
    input.on("error", (e) => {
      if (!settled) {
        settled = true;
        reject(e);
      }
    });

    gunzip.on("data", (chunk: Buffer) => {
      result.uncompressedBytes += chunk.length;
      if (result.uncompressedBytes > limits.maxUncompressedBytes) {
        return fail("limit", `Decompressed size passed ${(limits.maxUncompressedBytes / 1024 ** 3).toFixed(0)} GiB — stopped as a possible decompression bomb.`);
      }
      if (
        result.uncompressedBytes > limits.ratioFloorBytes &&
        result.compressedBytes > 0 &&
        result.uncompressedBytes / result.compressedBytes > limits.maxRatio
      ) {
        return fail("limit", `Expansion ratio above ${limits.maxRatio}:1 — stopped as a possible decompression bomb.`);
      }
    });
    gunzip.on("error", (e) => fail("gzip", e.message));

    parser.on("error", (e: Error) => fail("tar", e.message));
    parser.on("end", async () => {
      await Promise.all(pending);
      if (result.entries === 0 && result.gzipOk) {
        result.tarOk = false;
        result.tarError = result.tarError ?? "The archive contains no files.";
      }
      finish();
    });

    input.pipe(gunzip).pipe(parser as unknown as NodeJS.WritableStream);
  });
}
