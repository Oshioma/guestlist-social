// Size and date helpers shared by server and UI.

const UNIT: Record<string, number> = {
  b: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  mib: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
  gib: 1024 ** 3,
  t: 1024 ** 4,
  tb: 1024 ** 4,
  tib: 1024 ** 4,
};

/**
 * Parse a WHM-style size into bytes.
 * "123M", "1.5 GB", "2,048 MB", "unlimited" (-> null), "" (-> null).
 * A bare number is treated as megabytes, matching WHM's quota/disk-used columns.
 */
export function parseSize(input: unknown): number | null {
  if (input === null || input === undefined) return null;
  const s = String(input).trim().toLowerCase().replace(/,/g, "");
  if (!s || s === "unlimited" || s === "none" || s === "n/a" || s === "-" || s === "∞") return null;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*([a-z]*)$/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  const unit = m[2] || "m";
  const mult = UNIT[unit];
  if (mult === undefined) return null;
  return Math.round(n * mult);
}

export function formatBytes(bytes: number | null | undefined, digits = 1): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB", "PB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 ? 0 : digits)} ${units[i]}`;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "—";
  const s = Math.max(0, Math.round(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

function iso(y: number, mo: number, d: number): string | null {
  if (y < 1990 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${y.toString().padStart(4, "0")}-${mo.toString().padStart(2, "0")}-${d.toString().padStart(2, "0")}`;
}

/**
 * Parse the many date formats WHM exports into yyyy-mm-dd.
 * Supports: ISO, unix epoch seconds, "Jan 14 2006", "14 Jan 2006",
 * WHM listaccts "06 Jan 14 10:22" (yy Mon dd), and US m/d/yyyy.
 */
export function parseWhmDate(input: unknown): string | null {
  if (input === null || input === undefined) return null;
  const s = String(input).trim();
  if (!s) return null;

  if (/^\d{9,11}$/.test(s)) {
    const d = new Date(parseInt(s, 10) * 1000);
    return iso(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return iso(+m[1], +m[2], +m[3]);

  // WHM listaccts: "06 Jan 14 10:22" => 2006-01-14
  m = s.match(/^(\d{2})\s+([A-Za-z]{3})\s+(\d{1,2})(?:\s+\d{1,2}:\d{2})?$/);
  if (m && MONTHS[m[2].toLowerCase()]) return iso(2000 + +m[1], MONTHS[m[2].toLowerCase()], +m[3]);

  // "Jan 14 2006" / "January 14, 2006"
  m = s.match(/^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/);
  if (m && MONTHS[m[1].toLowerCase()]) return iso(+m[3], MONTHS[m[1].toLowerCase()], +m[2]);

  // "14 Jan 2006"
  m = s.match(/^(\d{1,2})\s+([A-Za-z]{3})[a-z]*\.?,?\s+(\d{4})/);
  if (m && MONTHS[m[2].toLowerCase()]) return iso(+m[3], MONTHS[m[2].toLowerCase()], +m[1]);

  // m/d/yyyy (WHM is US-localised)
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return iso(+m[3], +m[1], +m[2]);

  const t = Date.parse(s);
  if (!Number.isNaN(t)) {
    const d = new Date(t);
    return iso(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }
  return null;
}

export function quotaState(used: number | null, quota: number | null): "ok" | "near" | "over" | "unlimited" | "unknown" {
  if (used === null) return "unknown";
  if (quota === null) return "unlimited";
  if (quota <= 0) return "unknown";
  const r = used / quota;
  if (r >= 1) return "over";
  if (r >= 0.9) return "near";
  return "ok";
}
