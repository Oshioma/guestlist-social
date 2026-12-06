// Magic Setup remote MCP server (Streamable HTTP, stateless, JSON responses).
//
// Claude POSTs JSON-RPC here with an OAuth bearer token issued by
// /api/magic/oauth/token. No token → 401 with a pointer to the
// protected-resource metadata, which starts Claude's sign-in flow.

import { checkRateLimit } from "@/lib/auth/rate-limit";
import { audit } from "@/lib/magic/server/audit";
import { resourceUrl, wwwAuthenticate } from "@/lib/magic/mcp/oauth";
import { validateAccessToken } from "@/lib/magic/mcp/store";
import { loadMcpContext, effectiveScope } from "@/lib/magic/mcp/actor";
import { liveTools, explainError } from "@/lib/magic/mcp/tools";
import { MAGIC_INSTRUCTIONS, MAGIC_SERVER_INFO } from "@/lib/magic/mcp/instructions";
import { handleMessage, isSupportedVersionHeader, RPC, type JsonRpcResponse } from "@/lib/magic/mcp/jsonrpc";
import { bearerToken, readJson, requestOrigin } from "@/lib/magic/mcp/http";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const CLAUDE_ORIGINS = new Set(["https://claude.ai", "https://claude.com"]);

/** DNS-rebinding / cross-site protection (MCP transport spec): check Origin when present. */
function originAllowed(origin: string, self: string): boolean {
  if (origin === self || CLAUDE_ORIGINS.has(origin)) return true;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  const extra = (process.env.MAGIC_MCP_ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return extra.includes(origin);
}

function corsFor(req: Request, self: string): Record<string, string> {
  const o = req.headers.get("origin");
  if (!o || !originAllowed(o, self)) return {};
  return {
    "Access-Control-Allow-Origin": o,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version, Mcp-Session-Id",
    "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(body: unknown, status: number, headers: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

function rpcError(code: number, message: string, status: number, headers: Record<string, string>) {
  return json({ jsonrpc: "2.0", id: null, error: { code, message } }, status, headers);
}

export async function POST(req: Request) {
  const self = requestOrigin(req);
  const cors = corsFor(req, self);
  const origin = req.headers.get("origin");
  if (origin && !originAllowed(origin, self)) return rpcError(RPC.INVALID_REQUEST, "Origin not allowed.", 403, {});
  if (!isSupportedVersionHeader(req.headers.get("mcp-protocol-version"))) {
    return rpcError(RPC.INVALID_REQUEST, "Unsupported MCP-Protocol-Version.", 400, cors);
  }

  const raw = bearerToken(req);
  if (!raw) {
    return rpcError(RPC.INVALID_REQUEST, "Sign-in required.", 401, { ...cors, "WWW-Authenticate": wwwAuthenticate(self) });
  }
  const token = await validateAccessToken(raw, resourceUrl(self));
  if (!token) {
    return rpcError(RPC.INVALID_REQUEST, "The access token is invalid or expired.", 401, {
      ...cors,
      "WWW-Authenticate": wwwAuthenticate(self, { error: "invalid_token", description: "The access token is invalid or expired." }),
    });
  }
  const ctx = await loadMcpContext(token, self);
  if (!ctx) {
    return rpcError(RPC.INVALID_REQUEST, "You no longer have access to this workspace.", 401, {
      ...cors,
      "WWW-Authenticate": wwwAuthenticate(self, { error: "invalid_token", description: "Workspace access has ended." }),
    });
  }
  if (!(await checkRateLimit(`magic-mcp:${token.grantId}`, 240, 60))) {
    return rpcError(RPC.INVALID_REQUEST, "Too many requests. Slow down and try again in a minute.", 429, { ...cors, "Retry-After": "60" });
  }

  const body = await readJson(req);
  if (body === undefined) return rpcError(RPC.PARSE_ERROR, "Parse error: body must be JSON.", 400, cors);

  const env = {
    tools: liveTools(),
    ctx,
    serverInfo: MAGIC_SERVER_INFO,
    instructions: MAGIC_INSTRUCTIONS,
    scope: effectiveScope(token.scope, ctx),
    explainError,
    defaultTimeoutMs: 30_000,
    onToolCall: async (rec: { tool: string; outcome: "success" | "failure" | "denied"; durationMs: number; error?: string }) => {
      await audit({
        accountId: token.accountId,
        actorType: "claude",
        actorUserId: token.userId,
        action: `mcp.${rec.tool}`,
        outcome: rec.outcome,
        summary: `${token.isClaude ? "Claude" : "A connected app"} used ${rec.tool}${rec.outcome === "success" ? "" : ` (${rec.outcome})`}`,
        details: { client: token.clientName, durationMs: rec.durationMs, ...(rec.error ? { error: rec.error } : {}) },
      });
    },
  };

  if (Array.isArray(body)) {
    // JSON-RPC batches (2025-03-26 clients). Capped to keep work bounded.
    if (body.length === 0 || body.length > 20) return rpcError(RPC.INVALID_REQUEST, "Batch must contain 1–20 messages.", 400, cors);
    const out: JsonRpcResponse[] = [];
    for (const m of body) {
      const r = await handleMessage(m, env);
      if (r) out.push(r);
    }
    return out.length ? json(out, 200, cors) : new Response(null, { status: 202, headers: cors });
  }

  const res = await handleMessage(body, env);
  return res ? json(res, 200, cors) : new Response(null, { status: 202, headers: cors });
}

// No server-initiated stream and no sessions: GET/DELETE are not offered.
export function GET() {
  return new Response("Magic Setup MCP endpoint. Add this URL to Claude as a custom connector.", {
    status: 405,
    headers: { Allow: "POST", "Content-Type": "text/plain" },
  });
}

export function DELETE() {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
}

export function OPTIONS(req: Request) {
  return new Response(null, { status: 204, headers: corsFor(req, requestOrigin(req)) });
}
