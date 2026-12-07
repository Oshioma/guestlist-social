// Thin GitHub REST client: fixed host, timeouts, bounded retries, and errors
// normalised to ProviderError so callers branch on `kind`, never on text.

import { ProviderError, type ProviderErrorKind } from "../types";
import { GITHUB_API } from "./config";
import { redactString } from "../../redact";

export type GithubResponse<T> = { status: number; data: T; headers: Headers };

type Opts = {
  body?: unknown;
  /** Retries for 5xx / secondary rate limits. Default: 2 for GET, 0 otherwise. */
  retries?: number;
  timeoutMs?: number;
  /** Treat these statuses as success (e.g. 404 when probing). */
  allow?: number[];
  fetchImpl?: typeof fetch;
};

export function classifyGithubError(status: number, headers: Headers, message: string): { kind: ProviderErrorKind; retryAfterMs?: number } {
  const remaining = headers.get("x-ratelimit-remaining");
  const retryAfter = headers.get("retry-after");
  const reset = headers.get("x-ratelimit-reset");
  if (status === 401) return { kind: "unauthorised" };
  if (status === 429 || ((status === 403 || status === 429) && (remaining === "0" || retryAfter || /rate limit/i.test(message)))) {
    const ms = retryAfter ? Number(retryAfter) * 1000 : reset ? Math.max(0, Number(reset) * 1000 - Date.now()) : 60_000;
    return { kind: "rate_limited", retryAfterMs: Number.isFinite(ms) ? Math.min(ms, 15 * 60_000) : 60_000 };
  }
  if (status === 403) return { kind: "forbidden" };
  if (status === 404) return { kind: "not_found" };
  if (status === 409) return { kind: "conflict" };
  if (status === 422) return { kind: /already exists/i.test(message) ? "conflict" : "validation" };
  if (status >= 500) return { kind: "unavailable" };
  return { kind: "unknown" };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function githubRequest<T = unknown>(
  token: string,
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  path: string,
  opts: Opts = {}
): Promise<GithubResponse<T>> {
  if (!path.startsWith("/") || path.includes("://")) throw new Error("githubRequest takes an API path");
  const doFetch = opts.fetchImpl ?? fetch;
  const retries = opts.retries ?? (method === "GET" ? 2 : 0);
  let attempt = 0;
  for (;;) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 15_000);
    let res: Response;
    try {
      res = await doFetch(`${GITHUB_API}${path}`, {
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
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
      throw new ProviderError("github", "unavailable", e instanceof Error && e.name === "AbortError" ? "GitHub took too long to answer." : "Couldn't reach GitHub.");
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

    const message = typeof data === "object" && data && "message" in data ? String((data as { message: unknown }).message) : `HTTP ${res.status}`;
    const details =
      typeof data === "object" && data && "errors" in data && Array.isArray((data as { errors: unknown[] }).errors)
        ? (data as { errors: { message?: string }[] }).errors.map((e) => e.message).filter(Boolean).join("; ")
        : "";
    const { kind, retryAfterMs } = classifyGithubError(res.status, res.headers, `${message} ${details}`);
    const retryable = kind === "unavailable" || (kind === "rate_limited" && (retryAfterMs ?? 0) <= 5_000);
    if (retryable && attempt < retries) {
      attempt++;
      await sleep(Math.max(retryAfterMs ?? 0, 500 * 2 ** attempt));
      continue;
    }
    throw new ProviderError("github", kind, redactString(`GitHub: ${message}${details ? ` (${details})` : ""}`).slice(0, 300), retryAfterMs);
  }
}
