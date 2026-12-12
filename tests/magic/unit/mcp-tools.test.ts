import { test } from "node:test";
import assert from "node:assert/strict";
import { liveTools, IMPLEMENTED_TOOL_NAMES } from "@/lib/magic/mcp/tools";
import { MAGIC_TOOLS, MAGIC_MCP_LIVE_STAGE } from "@/lib/magic/mcp/catalog";
import { toolListing } from "@/lib/magic/mcp/jsonrpc";

test("every catalogued live tool is implemented, and nothing unlisted is advertised", () => {
  const catalogLive = MAGIC_TOOLS.filter((t) => t.stage <= MAGIC_MCP_LIVE_STAGE).map((t) => t.name).sort();
  assert.deepEqual(liveTools().map((t) => t.name).sort(), catalogLive);
  for (const name of IMPLEMENTED_TOOL_NAMES) {
    assert.ok(MAGIC_TOOLS.some((t) => t.name === name), `${name} missing from catalog`);
  }
});

const APPROVAL_GATED = ["magic_rollback_deployment", "magic_execute_repair", "magic_prepare_dns_move", "magic_replace_dns_records", "magic_configure_redirects", "magic_restore_database"];

test("tool metadata matches the catalogue and produces valid object schemas", () => {
  for (const tool of liveTools()) {
    const cat = MAGIC_TOOLS.find((t) => t.name === tool.name)!;
    assert.equal(tool.readOnly, cat.sensitivity === "read", `${tool.name} readOnly vs catalog sensitivity`);
    assert.equal(tool.scope, tool.readOnly ? "magic:read" : "magic:write");
    // "sensitive" tools may only ask for approval (Stage 8a): each must be on this reviewed list.
    if (cat.sensitivity === "sensitive") assert.ok(APPROVAL_GATED.includes(tool.name), `${tool.name} is sensitive but not a reviewed approval-gated tool`);
    const listing = toolListing(tool);
    assert.equal(listing.inputSchema.type, "object");
    assert.ok(listing.description.length > 20);
  }
});

test("update_requirements rejects unknown answer keys", () => {
  const tool = liveTools().find((t) => t.name === "magic_update_requirements")!;
  const r = tool.input.safeParse({ projectId: "6f1c1c1e-1d2b-4c3a-9e8f-0a1b2c3d4e5f", answers: { budget: 5 } });
  assert.equal(r.success, false);
  const ok = tool.input.safeParse({ projectId: "6f1c1c1e-1d2b-4c3a-9e8f-0a1b2c3d4e5f", answers: { siteType: "shop" } });
  assert.equal(ok.success, true);
});
