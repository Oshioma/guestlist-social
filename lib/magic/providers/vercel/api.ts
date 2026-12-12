// Thin Vercel REST client: fixed host, timeouts, bounded retries, team
// scoping, and errors normalised to ProviderError so callers branch on
// `kind` (plus Vercel's own error `code`), never on free text.

import { ProviderError, type ProviderErrorKind } from "../types";
import { VERCEL_API } from "./config";
import { redactString } from "../../redact";

export type VercelResponse<T> = { status: number; data: T; headers: Headers };

type Opts = {
  body?: unknown;
  /** Team the installation belongs to (null/undefined for a personal account). */
  teamId?: string | null;
  /** Retries for 5xx / short rate limits. Default: 2 for GET, 0 otherwise. */
  retries?: number;
  timeoutMs?: number;
  /** Treat these statuses as success (e.g. 404 when probing). */
  allow?: number[];
  fetchImpl?: typeof fetch;
};

/** Vercel error with its machine-readable `code` (e.g. "forbidden", "not_found"). */
export class VercelApiError extends ProviderError {
  constructor(kind: ProviderErrorKind, message: string, public readonly code: string | null, public readonly status: number, retryAfterMs?: number) {
    super("vercel", kind, message, retryAfterMs);
  }
}

export function classifyVercelError(status: number, headers: Headers, code: string | null): { kind: ProviderErrorKind; retryAfterMs?: number } {
  if (status === 429 || code === "rate_limited" || code === "rate_limit_exceeded") {
    const retryAfter = Number(headers.get("retry-after"));
    const reset = Number(headers.get("x-ratelimit-reset"));
    const ms = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : Number.isFinite(reset) && reset > 0 ? reset * 1000 - Date.now() : 60_000;
    return { kind: "rate_limited", retryAfterMs: Math.min(Math.max(ms, 1000), 15 * 60_000) };
  }
  if (status === 401) return { kind: "unauthorised" };
  if (status === 402) return { kind: "quota" };
  if (status === 403) return { kind: code === "integration_configuration_disabled" ? "unauthorised" : "forbidden" };
  if (status === 404) return { kind: "not_found" };
  if (status === 409) return { kind: "conflict" };
  if (status === 400 || status === 422) return { kind: "validation" };
  if (status >= 500) return { kind: "unavailable" };
  return { kind: "unknown" };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function vercelRequest<T = unknown>(
  token: string,
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  path: string,
  opts: Opts = {}
): Promise<VercelResponse<T>> {
  if (!path.startsWith("/") || path.includes("://")) throw new Error("vercelRequest takes an API path");
  const url = new URL(`${VERCEL_API}${path}`);
  if (url.origin !== VERCEL_API) throw new Error("vercelRequest: bad path");
  if (opts.teamId) url.searchParams.set("teamId", opts.teamId);
  const doFetch = opts.fetchImpl ?? fetch;
  const retries = opts.retries ?? (method === "GET" ? 2 : 0);
  let attempt = 0;
  for (;;) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 15_000);
    let res: Response;
    try {
      res = await doFetch(url.toString(), {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "User-Agent": "Magic-Setup",
          ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: ctrl.signal,
        redirect: "error",
        cache: "no-store",
      });
    } catch (e) {
      clearTimeout(timer);
      if (attempt < retries) {
        attempt++;
        await sleep(500 * 2 ** attempt);
        continue;
      }
      throw new VercelApiError("unavailable", e instanceof Error && e.name === "AbortError" ? "Vercel took too long to answer." : "Couldn't reach Vercel.", null, 0);
    }
    clearTimeout(timer);

    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (res.ok || opts.allow?.includes(res.status)) return { status: res.status, data: data as T, headers: res.headers };

    // Most endpoints wrap errors as { error: { code, message } }; the registrar API returns { status, code, message }.
    const err =
      typeof data === "object" && data && "error" in data
        ? (data as { error: { code?: string; message?: string } }).error
        : typeof data === "object" && data && "code" in data
          ? (data as { code?: string; message?: string })
          : null;
    const code = typeof err?.code === "string" ? err.code : null;
    const message = typeof err?.message === "string" ? err.message : `HTTP ${res.status}`;
    const { kind, retryAfterMs } = classifyVercelError(res.status, res.headers, code);
    const retryable = kind === "unavailable" || (kind === "rate_limited" && (retryAfterMs ?? 0) <= 5_000);
    if (retryable && attempt < retries) {
      attempt++;
      await sleep(Math.max(retryAfterMs ?? 0, 500 * 2 ** attempt));
      continue;
    }
    throw new VercelApiError(kind, redactString(`Vercel: ${message}`).slice(0, 300), code, res.status, retryAfterMs);
  }
}
