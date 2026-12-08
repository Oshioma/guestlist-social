// Secret redaction for anything Magic writes to a log, an audit row, an error
// message or an MCP response. Defence in depth: code should never pass a
// secret here in the first place, but if one slips through it is masked.
//
// Pure module: safe for client and server code.

const SENSITIVE_KEY =
  /(pass(word)?|secret|token|api[-_]?key|private[-_]?key|authorization|cookie|session|credential|client[-_]?secret|service[-_]?role|db[-_]?pass|signature|refresh)/i;

// Recognisable secret formats from the providers Magic talks to.
const SECRET_PATTERNS: RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\b(sk|rk)_(live|test)_[A-Za-z0-9]{10,}\b/g, // Stripe secret / restricted keys
  /\bwhsec_[A-Za-z0-9]{10,}\b/g, // Stripe webhook secrets
  /\bre_[A-Za-z0-9_]{16,}\b/g, // Resend API keys
  /\bsbp_[A-Za-z0-9]{20,}\b/g, // Supabase personal access tokens
  /\bsb_secret_[A-Za-z0-9_-]{10,}\b/g, // Supabase secret keys
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, // JWTs (incl. legacy service_role)
  /\bmgc_(at|rt|ac|cs)_[A-Za-z0-9_-]{16,}/g, // Magic's own MCP OAuth tokens
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(postgres(ql)?):\/\/[^\s:@/]+:[^\s@/]+@/gi, // connection strings with passwords
];

export const REDACTED = "[redacted]";

export function redactString(input: string): string {
  let out = input;
  for (const p of SECRET_PATTERNS) out = out.replace(p, REDACTED);
  return out;
}

/** Deep-redact a value for logging. Cycles and depth are bounded. */
export function redact<T>(value: T, depth = 0, seen = new WeakSet<object>()): T {
  if (depth > 8) return REDACTED as unknown as T;
  if (typeof value === "string") return redactString(value) as unknown as T;
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value as object)) return "[circular]" as unknown as T;
  seen.add(value as object);
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1, seen)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SENSITIVE_KEY.test(k) ? REDACTED : redact(v, depth + 1, seen);
  }
  return out as T;
}

/** A safe, user-presentable message from any thrown value. */
export function safeErrorMessage(e: unknown, fallback = "Something went wrong."): string {
  const msg = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  if (!msg) return fallback;
  return redactString(msg).slice(0, 500);
}
