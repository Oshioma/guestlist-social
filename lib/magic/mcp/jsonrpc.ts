// Minimal, stateless MCP server core (JSON-RPC 2.0 over Streamable HTTP,
// JSON responses only). Kept free of Next/Supabase imports so it can be unit
// tested with fake tools.
//
// Supported: initialize, ping, tools/list, tools/call, notifications.
// Not offered (so not advertised): resources, prompts, sampling, sessions,
// server-sent events.

import { z } from "zod";
import { redact, safeErrorMessage } from "../redact";

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

export const RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

/** Claude truncates tool results over ~150k characters; stay well under. */
export const MAX_RESULT_CHARS = 100_000;

export type JsonRpcId = string | number;
export type JsonRpcRequest = { jsonrpc: "2.0"; id?: JsonRpcId | null; method: string; params?: unknown };
export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: JsonRpcId | null; result: unknown }
  | { jsonrpc: "2.0"; id: JsonRpcId | null; error: { code: number; message: string; data?: unknown } };

/** A failure the model should read and act on (shown as an isError tool result). */
export class ToolError extends Error {}

export type ToolOutput = {
  /** Plain-English summary for the model to relay. */
  text: string;
  /** Machine-readable result (structuredContent). */
  data: Record<string, unknown>;
};

export type ToolDef<C> = {
  name: string;
  title: string;
  description: string;
  input: z.ZodType;
  /** Scope the token needs to call it. */
  scope: "magic:read" | "magic:write";
  readOnly: boolean;
  destructive?: boolean;
  /** Talks to services outside Magic (e.g. public DNS). */
  openWorld?: boolean;
  timeoutMs?: number;
  handler: (args: never, ctx: C) => Promise<ToolOutput>;
};

export type ToolCallRecord = {
  tool: string;
  outcome: "success" | "failure" | "denied";
  durationMs: number;
  error?: string;
};

export type ServerEnv<C> = {
  tools: readonly ToolDef<C>[];
  ctx: C;
  serverInfo: { name: string; title: string; version: string };
  instructions: string;
  /** Scopes on the caller's token. */
  scope: string;
  /** Called once per tools/call, after it finishes. Must not throw. */
  onToolCall?: (rec: ToolCallRecord) => Promise<void>;
  /** Map domain errors (e.g. MagicError) to a model-facing message, or null. */
  explainError?: (e: unknown) => string | null;
  defaultTimeoutMs?: number;
};

const ok = (id: JsonRpcId | null, result: unknown): JsonRpcResponse => ({ jsonrpc: "2.0", id, result });
const fail = (id: JsonRpcId | null, code: number, message: string, data?: unknown): JsonRpcResponse => ({
  jsonrpc: "2.0",
  id,
  error: data === undefined ? { code, message } : { code, message, data },
});

export function negotiateVersion(requested: unknown): string {
  return typeof requested === "string" && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
    ? requested
    : LATEST_PROTOCOL_VERSION;
}

export function isSupportedVersionHeader(v: string | null): boolean {
  return v === null || (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(v);
}

export function toolListing<C>(tool: ToolDef<C>) {
  const schema = z.toJSONSchema(tool.input, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  delete schema.$schema;
  if (schema.type !== "object") throw new Error(`Tool ${tool.name} input must be an object schema`);
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: schema,
    annotations: {
      title: tool.title,
      readOnlyHint: tool.readOnly,
      destructiveHint: tool.destructive ?? false,
      idempotentHint: tool.readOnly,
      openWorldHint: tool.openWorld ?? false,
    },
  };
}

function isRequest(m: unknown): m is JsonRpcRequest {
  if (!m || typeof m !== "object" || Array.isArray(m)) return false;
  const r = m as Record<string, unknown>;
  return r.jsonrpc === "2.0" && typeof r.method === "string";
}

function validId(id: unknown): id is JsonRpcId {
  return typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
}

function clip(text: string): string {
  return text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n…(truncated)` : text;
}

function toolResult(out: ToolOutput) {
  const data = redact(out.data);
  const tooBig = JSON.stringify(data).length > MAX_RESULT_CHARS;
  const structured = tooBig ? { truncated: true, note: "Result too large; see the text summary." } : data;
  return {
    content: [{ type: "text", text: clip(redact(out.text)) }],
    structuredContent: structured,
    isError: false,
  };
}

function toolError(message: string) {
  return { content: [{ type: "text", text: safeErrorMessage(message) }], isError: true };
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ToolError(`This took longer than ${Math.round(ms / 1000)} seconds and was stopped. Try again.`)), ms);
  });
  try {
    return await Promise.race([p, t]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Handle one JSON-RPC message. Returns null for notifications and responses
 * (the HTTP layer answers those with 202 Accepted).
 */
export async function handleMessage<C>(message: unknown, env: ServerEnv<C>): Promise<JsonRpcResponse | null> {
  if (!isRequest(message)) {
    // A client response (we never send requests) or garbage.
    const m = message as Record<string, unknown> | null;
    if (m && typeof m === "object" && m.jsonrpc === "2.0" && ("result" in m || "error" in m)) return null;
    return fail(null, RPC.INVALID_REQUEST, "Invalid JSON-RPC request.");
  }
  const isNotification = !("id" in message) || message.id === undefined;
  if (isNotification) return null;
  if (!validId(message.id)) return fail(null, RPC.INVALID_REQUEST, "Request id must be a string or number.");
  const id = message.id;
  const params = (message.params ?? {}) as Record<string, unknown>;
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    return fail(id, RPC.INVALID_PARAMS, "params must be an object.");
  }

  switch (message.method) {
    case "initialize":
      return ok(id, {
        protocolVersion: negotiateVersion(params.protocolVersion),
        capabilities: { tools: { listChanged: false } },
        serverInfo: env.serverInfo,
        instructions: env.instructions,
      });

    case "ping":
      return ok(id, {});

    case "tools/list":
      return ok(id, { tools: env.tools.map(toolListing) });

    case "tools/call": {
      const name = params.name;
      const tool = typeof name === "string" ? env.tools.find((t) => t.name === name) : undefined;
      if (!tool) return fail(id, RPC.INVALID_PARAMS, `Unknown tool: ${typeof name === "string" ? name.slice(0, 100) : "(none)"}`);
      const started = Date.now();
      const record = async (outcome: ToolCallRecord["outcome"], error?: string) => {
        try {
          await env.onToolCall?.({ tool: tool.name, outcome, durationMs: Date.now() - started, error });
        } catch {
          /* auditing must never break a call */
        }
      };

      if (!env.scope.split(" ").includes(tool.scope)) {
        const msg =
          tool.scope === "magic:write"
            ? "This connection is view-only, so it can't make changes. A workspace owner or admin can reconnect Claude with full access."
            : "This connection doesn't allow that.";
        await record("denied", "insufficient_scope");
        return ok(id, toolError(msg));
      }

      const parsed = tool.input.safeParse(params.arguments ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const where = issue?.path.length ? ` (${issue.path.join(".")})` : "";
        await record("failure", "invalid_arguments");
        return ok(id, toolError(`Invalid arguments${where}: ${issue?.message ?? "check the input"}.`));
      }

      try {
        const out = await withTimeout(
          tool.handler(parsed.data as never, env.ctx),
          tool.timeoutMs ?? env.defaultTimeoutMs ?? 30_000
        );
        await record("success");
        return ok(id, toolResult(out));
      } catch (e) {
        const explained = e instanceof ToolError ? e.message : env.explainError?.(e) ?? null;
        await record("failure", explained ?? (e instanceof Error ? e.name : "error"));
        if (!explained) console.error(`magic mcp tool ${tool.name} failed:`, safeErrorMessage(e));
        return ok(id, toolError(explained ?? "Magic Setup hit an unexpected problem. Nothing was changed. Please try again."));
      }
    }

    default:
      return fail(id, RPC.METHOD_NOT_FOUND, `Method not found: ${message.method.slice(0, 100)}`);
  }
}
