import os from "node:os";
import path from "node:path";
import fs from "node:fs";

/**
 * Where everything lives. The archive root defaults to ~/Oshioma Archives and can be
 * overridden with OA_ROOT (the demo and tests use this).
 */
export const APP_VERSION = "0.1.0";
export const PORT = Number(process.env.OA_PORT || 4377);
export const HOST = "127.0.0.1"; // localhost only, never 0.0.0.0

export const ARCHIVE_ROOT = path.resolve(process.env.OA_ROOT || path.join(os.homedir(), "Oshioma Archives"));

export const DIRS = {
  root: ARCHIVE_ROOT,
  originals: path.join(ARCHIVE_ROOT, "Original Backups"),
  incoming: path.join(ARCHIVE_ROOT, "Original Backups", ".incoming"),
  extracted: path.join(ARCHIVE_ROOT, "Extracted Websites"),
  previews: path.join(ARCHIVE_ROOT, "Website Previews"),
  images: path.join(ARCHIVE_ROOT, "Image Library"),
  reports: path.join(ARCHIVE_ROOT, "Reports"),
  database: path.join(ARCHIVE_ROOT, "Database"),
};

export const DB_PATH = path.join(DIRS.database, "archives.sqlite");

export const DEFAULT_WATCH_FOLDER = path.resolve(process.env.OA_WATCH || path.join(os.homedir(), "Downloads"));

export function ensureFolderStructure(): void {
  for (const dir of Object.values(DIRS)) fs.mkdirSync(dir, { recursive: true });
  const readme = path.join(ARCHIVE_ROOT, "README.txt");
  if (!fs.existsSync(readme)) {
    fs.writeFileSync(
      readme,
      [
        "Oshioma Archives",
        "================",
        "",
        "Original Backups/   Untouched cPanel archives (read-only), one folder per domain,",
        "                    each with metadata.json and checksum.sha256.",
        "Extracted Websites/ Safe extractions of website files and database dumps.",
        "Website Previews/   Static previews (stage 2).",
        "Image Library/      Images harvested from old sites (stage 2).",
        "Reports/            Completion and verification reports.",
        "Database/           The app's SQLite database.",
        "",
        "Verify an archive by hand:  shasum -a 256 -c checksum.sha256",
        "",
      ].join("\n"),
    );
  }
}
