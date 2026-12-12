// Thin Supabase Management API client: fixed host, timeouts, bounded retries,
// errors normalised to ProviderError. Rate limits are per endpoint and
// shared by everyone using Magic's OAuth app, so 429s are expected and
// surfaced with a retry time rather than hammered.

import { ProviderError, type ProviderErrorKind } from "../types";
import { SUPABASE_API } from "./config";
import { redactString } from "../../redact";

export type SupabaseResponse<T> = { status: number; data: T; headers: Headers };

type Opts = { body?: unknown; retries?: number; timeoutMs?: number; allow?: number[]; fetchImpl?: typeof fetch };

export class SupabaseApiError extends ProviderError {
  constructor(kind: ProviderErrorKind, message: string, public readonly status: number, retryAfterMs?: number) {
    super("supabase", kind, message, retryAfterMs);
  }
}

export function classifySupabaseError(status: number, headers: Headers, message: string): { kind: ProviderErrorKind; retryAfterMs?: number } {
  if (status === 429) {
    const ra = Number(headers.get("retry-after"));
    const reset = Number(headers.get("x-ratelimit-reset"));
    const ms = Number.isFinite(ra) && ra > 0 ? ra * 1000 : Number.isFinite(reset) && reset > 0 ? reset * 1000 : 60_000;
    return { kind: "rate_limited", retryAfterMs: Math.min(Math.max(ms, 1000), 15 * 60_000) };
  }
  if (status === 401) return { kind: "unauthorised" };
  if (status === 402) return { kind: "quota" };
  if (status === 403) return { kind: "forbidden" };
  if (status === 404) return { kind: "not_found" };
  if (status === 409) return { kind: "conflict" };
  if (status === 400 || status === 422) return { kind: /limit|maximum|free projects|quota/i.test(message) ? "quota" : "validation" };
  if (status >= 500) return { kind: "unavailable" };
  return { kind: "unknown" };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function supabaseRequest<T = unknown>(
  token: string,
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  path: string,
  opts: Opts = {}
): Promise<SupabaseResponse<T>> {
  if (!path.startsWith("/v1/") || path.includes("://")) throw new Error("supabaseRequest takes a /v1/ API path");
  const url = new URL(`${SUPABASE_API}${path}`);
  if (url.origin !== SUPABASE_API) throw new Error("supabaseRequest: bad path");
  const doFetch = opts.fetchImpl ?? fetch;
  const retries = opts.retries ?? (method === "GET" ? 2 : 0);
  let attempt = 0;
  for (;;) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 20_000);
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
      throw new SupabaseApiError("unavailable", e instanceof Error && e.name === "AbortError" ? "Supabase took too long to answer." : "Couldn't reach Supabase.", 0);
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
    const message =
      typeof data === "object" && data
        ? String((data as { message?: unknown; error?: unknown }).message ?? (data as { error?: unknown }).error ?? `HTTP ${res.status}`)
        : typeof data === "string" && data
          ? data.slice(0, 200)
          : `HTTP ${res.status}`;
    const { kind, retryAfterMs } = classifySupabaseError(res.status, res.headers, message);
    const retryable = kind === "unavailable" || (kind === "rate_limited" && (retryAfterMs ?? 0) <= 5_000);
    if (retryable && attempt < retries) {
      attempt++;
      await sleep(Math.max(retryAfterMs ?? 0, 500 * 2 ** attempt));
      continue;
    }
    throw new SupabaseApiError(kind, redactString(`Supabase: ${message}`).slice(0, 300), res.status, retryAfterMs);
  }
}
