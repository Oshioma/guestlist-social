// Thin Resend API client: fixed host, required User-Agent, timeouts, bounded
// retries, errors normalised to ProviderError.
//
// Verified against resend.com/docs (2026-12-12): errors are
// {statusCode, name, message}; the default rate limit is 10 requests/second
// per team (429 with retry-after); a domain another team already uses comes
// back 403 validation_error "…has been registered already"; a missing OAuth
// scope is 403 invalid_permission.

import { ProviderError, type ProviderErrorKind } from "../types";
import { RESEND_API } from "./config";
import { redactString } from "../../redact";

export type ResendResponse<T> = { status: number; data: T; headers: Headers };

type Opts = { body?: unknown; retries?: number; timeoutMs?: number; allow?: number[]; idempotencyKey?: string; fetchImpl?: typeof fetch };

export class ResendApiError extends ProviderError {
  constructor(kind: ProviderErrorKind, message: string, public readonly status: number, public readonly code: string | null, retryAfterMs?: number) {
    super("resend", kind, message, retryAfterMs);
  }
}

export function classifyResendError(status: number, headers: Headers, name: string | null, message: string): { kind: ProviderErrorKind; retryAfterMs?: number } {
  if (status === 429) {
    const ra = Number(headers.get("retry-after"));
    const ms = Number.isFinite(ra) && ra > 0 ? ra * 1000 : 2_000;
    return { kind: "rate_limited", retryAfterMs: Math.min(Math.max(ms, 500), 15 * 60_000) };
  }
  if (name === "restricted_api_key" || name === "invalid_permission") return { kind: "forbidden" };
  if (status === 401) return { kind: "unauthorised" };
  if (status === 403 && /registered already|already been registered/i.test(message)) return { kind: "conflict" };
  if ((status === 403 || status === 422 || status === 400) && /\b(limit|quota|plan|upgrade)\b/i.test(message)) return { kind: "quota" };
  if (status === 403) return { kind: "forbidden" };
  if (status === 404) return { kind: "not_found" };
  if (status === 409) return name === "resource_locked" || name === "concurrent_idempotent_requests" ? { kind: "unavailable" } : { kind: "conflict" };
  if (status === 400 || status === 422) return { kind: "validation" };
  if (status >= 500) return { kind: "unavailable" };
  return { kind: "unknown" };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function resendRequest<T = unknown>(
  token: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  opts: Opts = {}
): Promise<ResendResponse<T>> {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("://") || path.startsWith("/oauth/")) throw new Error("resendRequest takes an API path");
  const url = new URL(`${RESEND_API}${path}`);
  if (url.origin !== RESEND_API) throw new Error("resendRequest: bad path");
  const doFetch = opts.fetchImpl ?? fetch;
  const retries = opts.retries ?? (method === "GET" || opts.idempotencyKey ? 2 : 0);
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
          ...(opts.idempotencyKey ? { "Idempotency-Key": opts.idempotencyKey } : {}),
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
        await sleep(400 * 2 ** attempt);
        continue;
      }
      throw new ResendApiError("unavailable", e instanceof Error && e.name === "AbortError" ? "Resend took too long to answer." : "Couldn't reach Resend.", 0, null);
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
    const obj = typeof data === "object" && data ? (data as { message?: unknown; name?: unknown; error?: unknown }) : null;
    const name = obj && typeof obj.name === "string" ? obj.name : obj && typeof obj.error === "string" ? obj.error : null;
    const message = obj && typeof obj.message === "string" ? obj.message : typeof data === "string" && data ? data.slice(0, 200) : `HTTP ${res.status}`;
    const { kind, retryAfterMs } = classifyResendError(res.status, res.headers, name, message);
    const retryable = kind === "unavailable" || (kind === "rate_limited" && (retryAfterMs ?? 0) <= 5_000);
    if (retryable && attempt < retries) {
      attempt++;
      await sleep(Math.max(retryAfterMs ?? 0, 400 * 2 ** attempt));
      continue;
    }
    throw new ResendApiError(kind, redactString(`Resend: ${message}`).slice(0, 300), res.status, name, retryAfterMs);
  }
}
