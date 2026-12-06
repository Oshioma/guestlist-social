import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { handleMessage, toolListing, ToolError, LATEST_PROTOCOL_VERSION, RPC, type ServerEnv, type ToolDef, type ToolCallRecord } from "@/lib/magic/mcp/jsonrpc";

type Ctx = { calls: string[] };

const echo: ToolDef<Ctx> = {
  name: "echo",
  title: "Echo",
  description: "Echo text",
  input: z.object({ text: z.string().max(10) }),
  scope: "magic:read",
  readOnly: true,
  handler: async (args: { text: string }, ctx) => {
    ctx.calls.push(args.text);
    return { text: `you said ${args.text}`, data: { text: args.text, token: "ghp_" + "a".repeat(36) } };
  },
};
const write: ToolDef<Ctx> = {
  name: "write",
  title: "Write",
  description: "Needs write",
  input: z.object({}),
  scope: "magic:write",
  readOnly: false,
  handler: async () => ({ text: "wrote", data: {} }),
};
const slow: ToolDef<Ctx> = {
  name: "slow",
  title: "Slow",
  description: "Never finishes",
  input: z.object({}),
  scope: "magic:read",
  readOnly: true,
  timeoutMs: 30,
  handler: () => new Promise(() => {}),
};
const boom: ToolDef<Ctx> = {
  name: "boom",
  title: "Boom",
  description: "Throws",
  input: z.object({ kind: z.enum(["tool", "domain", "internal"]) }),
  scope: "magic:read",
  readOnly: true,
  handler: async (args: { kind: string }) => {
    if (args.kind === "tool") throw new ToolError("friendly message");
    if (args.kind === "domain") throw new RangeError("domain thing");
    throw new Error("secret internal detail postgres://u:pw@db/x");
  },
};

function env(scope = "magic:read magic:write"): ServerEnv<Ctx> & { records: ToolCallRecord[] } {
  const records: ToolCallRecord[] = [];
  return {
    tools: [echo, write, slow, boom],
    ctx: { calls: [] },
    serverInfo: { name: "t", title: "T", version: "0" },
    instructions: "be nice",
    scope,
    records,
    onToolCall: async (r) => {
      records.push(r);
    },
    explainError: (e) => (e instanceof RangeError ? "explained" : null),
  };
}

const call = (name: string, args: unknown, id: number | string = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

test("initialize negotiates the protocol version and advertises tools only", async () => {
  const r = (await handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }, env())) as { result: Record<string, unknown> };
  assert.equal(r.result.protocolVersion, "2025-06-18");
  assert.deepEqual(r.result.capabilities, { tools: { listChanged: false } });
  assert.equal(r.result.instructions, "be nice");
  const r2 = (await handleMessage({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } }, env())) as { result: Record<string, unknown> };
  assert.equal(r2.result.protocolVersion, LATEST_PROTOCOL_VERSION);
});

test("notifications and client responses get no reply", async () => {
  assert.equal(await handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" }, env()), null);
  assert.equal(await handleMessage({ jsonrpc: "2.0", id: 5, result: {} }, env()), null);
});

test("protocol errors", async () => {
  const bad = (await handleMessage({ hello: 1 }, env())) as { error: { code: number } };
  assert.equal(bad.error.code, RPC.INVALID_REQUEST);
  const unknownMethod = (await handleMessage({ jsonrpc: "2.0", id: 1, method: "resources/list" }, env())) as { error: { code: number } };
  assert.equal(unknownMethod.error.code, RPC.METHOD_NOT_FOUND);
  const unknownTool = (await handleMessage(call("nope", {}), env())) as { error: { code: number } };
  assert.equal(unknownTool.error.code, RPC.INVALID_PARAMS);
  const badId = (await handleMessage({ jsonrpc: "2.0", id: { x: 1 }, method: "ping" }, env())) as { error: { code: number } };
  assert.equal(badId.error.code, RPC.INVALID_REQUEST);
  const ping = (await handleMessage({ jsonrpc: "2.0", id: "p", method: "ping" }, env())) as { id: string; result: unknown };
  assert.equal(ping.id, "p");
  assert.deepEqual(ping.result, {});
});

test("tools/list exposes JSON Schema and annotations", async () => {
  const r = (await handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, env())) as { result: { tools: ReturnType<typeof toolListing>[] } };
  const e = r.result.tools.find((t) => t.name === "echo")!;
  assert.equal(e.inputSchema.type, "object");
  assert.deepEqual(e.inputSchema.required, ["text"]);
  assert.equal(e.annotations.readOnlyHint, true);
  assert.equal(r.result.tools.find((t) => t.name === "write")!.annotations.readOnlyHint, false);
});

test("tools/call: success returns text + structuredContent, redacted, and is audited", async () => {
  const en = env();
  const r = (await handleMessage(call("echo", { text: "hi" }), en)) as { result: { content: { text: string }[]; structuredContent: Record<string, unknown>; isError: boolean } };
  assert.equal(r.result.isError, false);
  assert.equal(r.result.content[0].text, "you said hi");
  assert.equal(r.result.structuredContent.text, "hi");
  assert.equal(r.result.structuredContent.token, "[redacted]");
  assert.deepEqual(en.ctx.calls, ["hi"]);
  assert.equal(en.records[0].tool, "echo");
  assert.equal(en.records[0].outcome, "success");
});

test("tools/call: invalid arguments are a tool error the model can fix", async () => {
  const en = env();
  const r = (await handleMessage(call("echo", { text: "this is far too long" }), en)) as { result: { isError: boolean; content: { text: string }[] } };
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /Invalid arguments \(text\)/);
  assert.equal(en.ctx.calls.length, 0, "handler not called");
  assert.equal(en.records[0].outcome, "failure");
});

test("tools/call: write tools refused on a read-only token", async () => {
  const en = env("magic:read");
  const r = (await handleMessage(call("write", {}), en)) as { result: { isError: boolean; content: { text: string }[] } };
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /view-only/);
  assert.equal(en.records[0].outcome, "denied");
});

test("tools/call: timeouts and errors never leak internals", async () => {
  const en = env();
  const t = (await handleMessage(call("slow", {}), en)) as { result: { isError: boolean; content: { text: string }[] } };
  assert.equal(t.result.isError, true);
  assert.match(t.result.content[0].text, /stopped/);

  const tool = (await handleMessage(call("boom", { kind: "tool" }), en)) as { result: { content: { text: string }[] } };
  assert.equal(tool.result.content[0].text, "friendly message");
  const domain = (await handleMessage(call("boom", { kind: "domain" }), en)) as { result: { content: { text: string }[] } };
  assert.equal(domain.result.content[0].text, "explained");
  const internal = (await handleMessage(call("boom", { kind: "internal" }), en)) as { result: { isError: boolean; content: { text: string }[] } };
  assert.equal(internal.result.isError, true);
  assert.ok(!internal.result.content[0].text.includes("postgres"));
  assert.ok(!internal.result.content[0].text.includes("pw"));
});
