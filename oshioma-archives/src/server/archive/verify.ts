import type { Inventory, Issue } from "../../shared/types.js";
import { walkArchive, isUnsafePath, symlinkEscapes, type WalkLimits, type WalkResult } from "./walk.js";

export interface VerifyOutcome {
  walk: WalkResult;
  checksumOk: boolean | null;
  inventory: Inventory;
  issues: Issue[];
  status: "verified" | "warning" | "failed";
}

// Small files we read (never more than this) to build the inventory. Contents are parsed
// for names only; nothing sensitive (hashes, passwords) is ever stored.
const SMALL_READ_LIMIT = 2 * 1024 * 1024;

const CONFIG_PREFIXES = [
  "cp/", "userdata/", "dnszones/", "va/", "vf/", "vad/", "cron/", "ssl/", "sslcerts/", "sslkeys/", "meta/",
  "logs/", "httpfiles/", "domainkeys/", "suspended/", "locale/", "fp/", "apache_tls/", "mm/", "mma/", "bandwidth/",
];
const CONFIG_FILES = ["version", "quota", "ips", "addons", "pds", "sds", "sds2", "proftpdpasswd", "mysql.sql", "shadow", "homedir_paths", "nobodyfiles", "digestshadow"];

// Symlinks cPanel normally includes; they point at server paths and are expected.
const KNOWN_CPANEL_SYMLINKS = /(^|\/)(www|access-logs|public_ftp\/incoming)$/;

function emptyInventory(): Inventory {
  return {
    rootPrefix: null,
    totalEntries: 0,
    uncompressedBytes: 0,
    website: { files: 0, bytes: 0, htmlFiles: 0, phpFiles: 0, swfFiles: 0 },
    homedirOtherFiles: 0,
    databases: [],
    email: { accounts: [], mailboxes: [], totalMessages: 0 },
    config: { files: 0, present: [] },
    dns: { zones: [], mx: [], ns: [], a: [] },
    domains: { main: null, addon: [], sub: [], parked: [] },
    techHints: [],
    nestedHomedirTar: false,
    symlinks: [],
    symlinkCount: 0,
    hardlinkCount: 0,
    specialFiles: 0,
    unsafePaths: [],
    components: { website: false, databases: false, email: false, config: false },
  };
}

function readSmall(stream: { on(ev: string, fn: (...a: any[]) => void): unknown }, onDone: (text: string) => void) {
  const chunks: Buffer[] = [];
  let size = 0;
  stream.on("data", (c: Buffer) => {
    if (size < SMALL_READ_LIMIT) chunks.push(c);
    size += c.length;
  });
  stream.on("end", () => onDone(Buffer.concat(chunks).subarray(0, SMALL_READ_LIMIT).toString("utf8")));
}

/** Parse a BIND zone file for MX, NS and A records (names only). */
export function parseZone(zone: string, text: string, inv: Inventory) {
  let origin = zone.endsWith(".") ? zone : zone + ".";
  let lastName = "@";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/;.*$/, "").trimEnd();
    if (!line.trim()) continue;
    const o = line.match(/^\$ORIGIN\s+(\S+)/i);
    if (o) {
      origin = o[1];
      continue;
    }
    if (line.startsWith("$")) continue;
    const tokens = line.trim().split(/\s+/);
    let name = lastName;
    if (!/^\s/.test(line)) {
      name = tokens.shift() ?? "@";
      lastName = name;
    }
    // drop TTL and class
    while (tokens.length && (/^\d+[smhdw]?$/i.test(tokens[0]) || /^(IN|CH|HS)$/i.test(tokens[0]))) tokens.shift();
    const type = (tokens.shift() ?? "").toUpperCase();
    const fq = (n: string) => (n === "@" ? origin : n.endsWith(".") ? n : `${n}.${origin}`).replace(/\.$/, "");
    if (type === "MX" && tokens.length >= 2) inv.dns.mx.push({ zone, host: fq(tokens[1]) });
    else if (type === "NS" && tokens.length >= 1) inv.dns.ns.push({ zone, host: fq(tokens[0]) });
    else if (type === "A" && tokens.length >= 1) inv.dns.a.push({ zone, name: fq(name), ip: tokens[0] });
  }
}

/** Minimal reader for cPanel's userdata/main YAML (lists of domains only). */
export function parseUserdataMain(text: string, inv: Inventory) {
  let section: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const top = raw.match(/^(\w+):\s*(.*)$/);
    if (top) {
      section = top[1];
      if (section === "main_domain" && top[2]) inv.domains.main = top[2].replace(/['"]/g, "").trim();
      continue;
    }
    const item = raw.match(/^\s*-\s*(\S+)/);
    if (item && section) {
      const v = item[1].replace(/['"]/g, "");
      if (section === "addon_domains") inv.domains.addon.push(v);
      else if (section === "sub_domains") inv.domains.sub.push(v);
      else if (section === "parked_domains") inv.domains.parked.push(v);
    }
    const kv = raw.match(/^\s+([\w.-]+):\s*(\S+)/);
    if (kv && section === "addon_domains") inv.domains.addon.push(kv[1]);
  }
}

export async function verifyArchive(
  file: string,
  opts: {
    expectedSha256?: string | null;
    limits?: Partial<WalkLimits>;
    signal?: AbortSignal;
    onProgress?: (read: number, total: number) => void;
    archiveSizeBytes?: number;
  } = {},
): Promise<VerifyOutcome> {
  const inv = emptyInventory();
  const mailboxes = new Map<string, number>();
  const emailAccounts = new Set<string>();
  const configPresent = new Set<string>();
  const hints = new Set<string>();
  let homedirSeen = false;

  const walk = await walkArchive(file, {
    limits: opts.limits,
    signal: opts.signal,
    onProgress: opts.onProgress,
    onEntry: (e) => {
      const rel = e.rel.replace(/\/$/, "");
      if (rel === "" && e.type === "Directory") return; // the backup's own top-level folder

      if (isUnsafePath(e.rawPath) || isUnsafePath(rel)) {
        if (inv.unsafePaths.length < 50) inv.unsafePaths.push(e.rawPath);
        return;
      }
      if (e.type === "SymbolicLink") {
        inv.symlinkCount++;
        const escapes = symlinkEscapes(rel, e.linkpath);
        if (inv.symlinks.length < 200 && !(escapes && KNOWN_CPANEL_SYMLINKS.test(rel))) {
          inv.symlinks.push({ path: rel, target: e.linkpath, escapes });
        }
        return;
      }
      if (e.type === "Link") {
        inv.hardlinkCount++;
        return;
      }
      if (["CharacterDevice", "BlockDevice", "FIFO"].includes(e.type)) {
        inv.specialFiles++;
        return;
      }

      if (rel === "homedir.tar") {
        inv.nestedHomedirTar = true;
        return;
      }
      if (rel.startsWith("homedir/") || rel === "homedir") homedirSeen = true;
      if (e.type !== "File" && e.type !== "OldFile" && e.type !== "ContiguousFile") return;

      const lower = rel.toLowerCase();

      // ---- website files ----
      if (lower.startsWith("homedir/public_html/")) {
        inv.website.files++;
        inv.website.bytes += e.size;
        if (/\.html?$/.test(lower)) inv.website.htmlFiles++;
        if (/\.(php\d?|phtml)$/.test(lower)) inv.website.phpFiles++;
        if (lower.endsWith(".swf")) inv.website.swfFiles++;
        const sub = lower.slice("homedir/public_html/".length);
        if (sub === "wp-config.php" || /^[^/]+\/wp-config\.php$/.test(sub)) hints.add("WordPress");
        if (sub.endsWith("wp-includes/version.php")) hints.add("WordPress");
        if (sub === "configuration.php" || sub.endsWith("/libraries/joomla/") || sub.includes("administrator/manifests/files/joomla.xml")) hints.add("Joomla");
        if (sub.endsWith("sites/default/settings.php") || sub === "core/lib/drupal.php" || sub === "includes/bootstrap.inc") hints.add("Drupal");
        if (lower.endsWith(".swf")) hints.add("Flash");
        return;
      }

      // ---- email ----
      const mail = rel.match(/^homedir\/mail\/(?:([^/]+)\/([^/]+)\/)?(?:\.[^/]+\/)?(cur|new)\/[^/]+$/);
      if (mail) {
        const box = mail[1] && mail[2] ? `${mail[2]}@${mail[1]}` : "(default account)";
        mailboxes.set(box, (mailboxes.get(box) ?? 0) + 1);
        inv.email.totalMessages++;
        return;
      }
      const passwd = rel.match(/^homedir\/etc\/([^/]+)\/passwd$/);
      if (passwd) {
        e.claim();
        readSmall(e.stream, (text) => {
          for (const line of text.split(/\r?\n/)) {
            const user = line.split(":")[0]?.trim();
            if (user && /^[a-z0-9._+-]+$/i.test(user)) emailAccounts.add(`${user}@${passwd[1]}`);
          }
        });
        return;
      }

      if (rel.startsWith("homedir/")) {
        inv.homedirOtherFiles++;
        return;
      }

      // ---- databases ----
      const db = rel.match(/^(mysql|psql)\/([^/]+)\.(sql|tar|dump)$/);
      if (db) {
        inv.databases.push({ name: db[2], bytes: e.size });
        return;
      }

      // ---- DNS and domains ----
      const zone = rel.match(/^dnszones\/([^/]+)\.db$/);
      if (zone) {
        inv.dns.zones.push(zone[1]);
        configPresent.add("dnszones");
        inv.config.files++;
        e.claim();
        readSmall(e.stream, (text) => parseZone(zone[1], text, inv));
        return;
      }
      if (rel === "userdata/main") {
        configPresent.add("userdata");
        inv.config.files++;
        e.claim();
        readSmall(e.stream, (text) => parseUserdataMain(text, inv));
        return;
      }

      // ---- configuration ----
      const cfg = CONFIG_PREFIXES.find((p) => rel.startsWith(p));
      if (cfg || CONFIG_FILES.includes(rel)) {
        inv.config.files++;
        configPresent.add((cfg ?? rel).replace(/\/$/, ""));
      }
    },
  });

  inv.rootPrefix = walk.rootPrefix;
  inv.totalEntries = walk.entries;
  inv.uncompressedBytes = walk.uncompressedBytes;
  inv.email.accounts = [...emailAccounts].sort();
  inv.email.mailboxes = [...mailboxes.entries()].map(([mailbox, messages]) => ({ mailbox, messages })).sort((a, b) => b.messages - a.messages);
  inv.config.present = [...configPresent].sort();
  if (inv.website.files > 0) {
    if (!hints.size) {
      if (inv.website.phpFiles > 0) hints.add("Custom PHP");
      else if (inv.website.htmlFiles > 0) hints.add("Static HTML");
    }
  }
  inv.techHints = [...hints];
  inv.components = {
    website: inv.website.files > 0 || inv.nestedHomedirTar,
    databases: inv.databases.length > 0,
    email: inv.email.totalMessages > 0 || inv.email.accounts.length > 0,
    config: inv.config.files > 0,
  };

  // ---- checksum ----
  let checksumOk: boolean | null = null;
  if (opts.expectedSha256) checksumOk = opts.expectedSha256.toLowerCase() === walk.sha256;

  // ---- issues ----
  const issues: Issue[] = [];
  const add = (severity: Issue["severity"], code: string, message: string) => issues.push({ severity, code, message });

  if (!walk.gzipOk) add("error", "gzip", `Gzip integrity check failed: ${walk.gzipError}. The archive is corrupt or incomplete.`);
  else if (!walk.tarOk) add("error", "tar", `Tar structure is unreadable: ${walk.tarError}`);
  if (walk.limitError) add("error", "bomb", walk.limitError);
  if (checksumOk === false) add("error", "checksum", "SHA-256 does not match the checksum recorded when the file was copied in.");
  if (inv.unsafePaths.length) add("error", "unsafe_path", `${inv.unsafePaths.length} entr${inv.unsafePaths.length === 1 ? "y has" : "ies have"} unsafe paths (absolute or '..'), e.g. ${inv.unsafePaths[0]}. They will never be extracted.`);

  const intact = walk.gzipOk && walk.tarOk && !walk.limitError;
  if (intact) {
    if (!homedirSeen && !inv.nestedHomedirTar) add("error", "no_homedir", "No home directory in the archive — this does not look like a full cPanel account backup.");
    else if (inv.website.files === 0 && !inv.nestedHomedirTar) add("warning", "empty_website", "public_html contains no files — the website may be missing or the account was a mail-only account.");
    if (inv.techHints.some((h) => ["WordPress", "Joomla", "Drupal"].includes(h)) && inv.databases.length === 0) {
      add("warning", "missing_db", `${inv.techHints.join(", ")} detected but no database dump was found.`);
    }
    if (inv.databases.some((d) => d.bytes === 0)) add("warning", "empty_db", `Empty database dump: ${inv.databases.filter((d) => d.bytes === 0).map((d) => d.name).join(", ")}.`);
    if (inv.email.accounts.length > 0 && inv.email.totalMessages === 0) add("info", "no_mail", `${inv.email.accounts.length} email account(s) exist but no stored messages were found.`);
    if (inv.config.files === 0) add("warning", "no_config", "No cPanel configuration files (cp/, userdata/, dnszones/) found.");
    const size = opts.archiveSizeBytes ?? walk.compressedBytes;
    if (size < 50 * 1024) add("warning", "tiny", `Archive is only ${(size / 1024).toFixed(1)} KB — suspiciously small for a full account backup.`);
    if (inv.nestedHomedirTar) add("info", "nested_homedir", "Older backup format: the home directory is stored as a nested homedir.tar (inspected in place).");
    const escaping = inv.symlinks.filter((s) => s.escapes);
    if (escaping.length) add("warning", "symlink_escape", `${escaping.length} symlink(s) point outside the archive (e.g. ${escaping[0].path} → ${escaping[0].target}). Symlinks are never followed or extracted.`);
    if (inv.hardlinkCount) add("warning", "hardlinks", `${inv.hardlinkCount} hard link(s) found; they will not be extracted.`);
    if (inv.specialFiles) add("warning", "special_files", `${inv.specialFiles} device/FIFO entr${inv.specialFiles === 1 ? "y" : "ies"} found; they will not be extracted.`);
  }

  const status: VerifyOutcome["status"] = issues.some((i) => i.severity === "error")
    ? "failed"
    : issues.some((i) => i.severity === "warning")
      ? "warning"
      : "verified";

  return { walk, checksumOk, inventory: inv, issues, status };
}
