// HTTP plumbing shared by the OAuth endpoints and the MCP route.

import "server-only";

type HeaderSource = { get(name: string): string | null };

/**
 * The public origin the client used, e.g. https://guestlistsocial.com.
 *
 * The MCP `resource` must equal the URL the user pasted into Claude, so it is
 * derived from the request, not from config. MAGIC_PUBLIC_ORIGIN can pin it
 * (useful behind an unusual proxy). Vercel only routes hosts attached to the
 * project, so the Host header can't be pointed at an arbitrary domain.
 */
export function originFromHeaders(h: HeaderSource, fallbackUrl?: string): string {
  const pinned = process.env.MAGIC_PUBLIC_ORIGIN;
  if (pinned) return pinned.replace(/\/+$/, "");
  const host = (h.get("x-forwarded-host") ?? h.get("host") ?? "").split(",")[0].trim();
  if (host && /^[A-Za-z0-9.-]+(:\d+)?$/.test(host)) {
    const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
    const proto = (h.get("x-forwarded-proto") ?? (local ? "http" : "https")).split(",")[0].trim();
    return `${proto === "http" ? "http" : "https"}://${host}`;
  }
  if (fallbackUrl) return new URL(fallbackUrl).origin;
  return "https://guestlistsocial.com";
}

export function requestOrigin(req: Request): string {
  return originFromHeaders(req.headers, req.url);
}

/**
 * OAuth discovery, registration, token and revocation endpoints are called by
 * MCP clients, some of them browser-based. They use no cookies, so a wildcard
 * CORS policy is safe here (and only here).
 */
export const PUBLIC_CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};

export function preflight(): Response {
  return new Response(null, { status: 204, headers: PUBLIC_CORS });
}

export function jsonResponse(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      Pragma: "no-cache",
      ...PUBLIC_CORS,
      ...extra,
    },
  });
}

export function oauthError(error: string, description: string, status = 400, extra: Record<string, string> = {}): Response {
  return jsonResponse({ error, error_description: description }, status, extra);
}

const MAX_BODY = 64 * 1024;

/** Read a form-encoded (OAuth standard) or JSON body into a flat string map. */
export async function readParams(req: Request): Promise<Record<string, string> | null> {
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > MAX_BODY) return null;
  const text = await req.text();
  if (text.length > MAX_BODY) return null;
  const type = (req.headers.get("content-type") ?? "").toLowerCase();
  const out: Record<string, string> = {};
  if (type.includes("application/json")) {
    try {
      const obj = JSON.parse(text);
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
      for (const [k, v] of Object.entries(obj)) if (typeof v === "string") out[k] = v;
      return out;
    } catch {
      return null;
    }
  }
  for (const [k, v] of new URLSearchParams(text)) out[k] = v;
  return out;
}

export async function readJson(req: Request): Promise<unknown | undefined> {
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > MAX_BODY * 4) return undefined;
  const text = await req.text();
  if (text.length > MAX_BODY * 4) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** client_secret_basic credentials, if the Authorization header carries them. */
export function basicCredentials(req: Request): { clientId: string; clientSecret: string } | null {
  const h = req.headers.get("authorization");
  if (!h || !/^Basic\s+/i.test(h)) return null;
  try {
    const decoded = Buffer.from(h.replace(/^Basic\s+/i, ""), "base64").toString("utf8");
    const i = decoded.indexOf(":");
    if (i < 0) return null;
    return {
      clientId: decodeURIComponent(decoded.slice(0, i)),
      clientSecret: decodeURIComponent(decoded.slice(i + 1)),
    };
  } catch {
    return null;
  }
}

export function bearerToken(req: Request): string | null {
  const h = req.headers.get("authorization");
  if (!h) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(h.trim());
  return m ? m[1] : null;
}

export function clientIp(req: Request): string {
  const xff = req.headers.get("x-forwarded-for");
  const first = xff?.split(",")[0]?.trim();
  return first || req.headers.get("x-real-ip") || "unknown";
}
