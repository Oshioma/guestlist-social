import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ContactSchema,
  buyErrorMessage,
  dnsInstructions,
  domainState,
  needsExtraContactInfo,
  orderState,
  parsePrice,
  relativeHost,
} from "@/lib/magic/providers/vercel/domains";
import { classifyVercelError } from "@/lib/magic/providers/vercel/api";
import { recheckDelayMs, maxWaitMs } from "@/lib/magic/workflow/logic";
import { STEP_DEFINITIONS, stepsForPlan } from "@/lib/magic/workflow/definition";
import { inferSetupPlan } from "@/lib/magic/requirements";
import { MAGIC_TOOLS, MAGIC_MCP_LIVE_STAGE, stageLabel } from "@/lib/magic/mcp/catalog";
import { liveTools } from "@/lib/magic/mcp/tools";

test("relative host names, as DNS providers want them", () => {
  assert.equal(relativeHost("mybakery.com", "mybakery.com"), "@");
  assert.equal(relativeHost("www.mybakery.com.", "mybakery.com"), "www");
  assert.equal(relativeHost("_vercel.mybakery.co.uk", "mybakery.co.uk"), "_vercel");
  assert.equal(relativeHost("shop.eu.mybakery.com", "mybakery.com"), "shop.eu");
});

test("DNS records come from Vercel's answer, never hard-coded", () => {
  const cfg = {
    misconfigured: true,
    recommendedIPv4: [
      { rank: 2, value: ["198.51.100.9"] },
      { rank: 1, value: ["203.0.113.7", "203.0.113.8"] },
    ],
    recommendedCNAME: [
      { rank: 2, value: "other.vercel-dns.com." },
      { rank: 1, value: "abc123.vercel-dns-017.com." },
    ],
  };
  const apex = dnsInstructions("mybakery.com", "mybakery.com", { verified: true }, cfg);
  assert.deepEqual(apex, [{ type: "A", host: "@", fqdn: "mybakery.com", value: "203.0.113.7", purpose: "Points your domain at your website." }]);
  const www = dnsInstructions("www.mybakery.com", "mybakery.com", { verified: true }, cfg);
  assert.equal(www[0].type, "CNAME");
  assert.equal(www[0].host, "www");
  assert.equal(www[0].value, "abc123.vercel-dns-017.com");
  // Configured → nothing to add.
  assert.deepEqual(dnsInstructions("mybakery.com", "mybakery.com", { verified: true }, { misconfigured: false }), []);
  // Ownership TXT first when Vercel needs it.
  const txt = dnsInstructions("mybakery.com", "mybakery.com", { verified: false, verification: [{ type: "TXT", domain: "_vercel.mybakery.com", value: "vc-domain-verify=mybakery.com,abc", reason: "pending_domain_verification" }] }, cfg);
  assert.equal(txt[0].type, "TXT");
  assert.equal(txt[0].host, "_vercel");
  assert.equal(txt.length, 2);
  // Garbage from the API is ignored rather than shown.
  assert.deepEqual(dnsInstructions("mybakery.com", "mybakery.com", { verified: true }, { misconfigured: true, recommendedIPv4: [{ rank: 1, value: ["not-an-ip"] }] }), []);
});

test("domain state", () => {
  assert.equal(domainState({ verified: false }, { misconfigured: false }), "needs_verification");
  assert.equal(domainState({ verified: true }, { misconfigured: true }), "needs_records");
  assert.equal(domainState({ verified: true }, null), "needs_records");
  assert.equal(domainState({ verified: true }, { misconfigured: false }), "connected");
});

test("prices: numbers only; anything odd means 'no fixed price' (Magic won't buy)", () => {
  assert.deepEqual(parsePrice({ years: 1, purchasePrice: 11.25, renewalPrice: 20, transferPrice: 11.25 }), { years: 1, purchase: 11.25, renewal: 20 });
  assert.equal(parsePrice({ years: 1, purchasePrice: "premium", renewalPrice: 20 }).purchase, null);
  assert.equal(parsePrice({ purchasePrice: 0 }).purchase, null);
  assert.equal(parsePrice(null).purchase, null);
});

test("registration details are validated before anything is asked for", () => {
  const ok = ContactSchema.parse({ firstName: " Kate ", lastName: "Baker", email: "kate@example.test", phone: "+44 (20) 7946-0958", address1: "1 High St", city: "London", state: "Greater London", zip: "N1 1AA", country: "gb", companyName: "" });
  assert.equal(ok.phone, "+442079460958");
  assert.equal(ok.country, "GB");
  assert.equal(ok.firstName, "Kate");
  assert.equal(ok.companyName, undefined);
  assert.equal(ContactSchema.safeParse({ ...ok, phone: "020 7946 0958" }).success, false, "needs the country code");
  assert.equal(ContactSchema.safeParse({ ...ok, country: "Britain" }).success, false);
  assert.equal(ContactSchema.safeParse({ ...ok, email: "nope" }).success, false);
  assert.equal(ContactSchema.safeParse({ ...ok, state: "" }).success, false, "Vercel requires a state/region");
});

test("TLDs needing extra registry details are refused up front (unknown shapes count as 'needs more')", () => {
  assert.equal(needsExtraContactInfo(null), false);
  assert.equal(needsExtraContactInfo({}), false);
  assert.equal(needsExtraContactInfo({ type: "object", properties: {} }), false);
  assert.equal(needsExtraContactInfo({ type: "object", properties: { additional: { type: "object", required: ["nexus"] } } }), true);
  assert.equal(needsExtraContactInfo({ required: ["x"] }), true);
  assert.equal(needsExtraContactInfo("weird"), true);
});

test("buy errors say plainly that nothing was bought", () => {
  for (const code of ["expected_price_mismatch", "domain_not_available", "additional_contact_info_required", "not_authorized_for_scope"]) {
    assert.match(buyErrorMessage(code, 400) ?? "", /Nothing was bought/);
  }
  assert.match(buyErrorMessage(null, 402) ?? "", /payment method/);
  assert.equal(buyErrorMessage("something_new", 500), null);
});

test("registrar errors (top-level code) are classified like the rest", () => {
  assert.equal(classifyVercelError(400, new Headers(), "expected_price_mismatch").kind, "validation");
  assert.equal(classifyVercelError(403, new Headers(), "not_authorized_for_scope").kind, "forbidden");
});

test("order status", () => {
  assert.deepEqual(orderState({ status: "purchasing", domains: [{ domainName: "mybakery.com", status: "pending" }] }, "mybakery.com"), { state: "pending", error: null });
  assert.deepEqual(orderState({ status: "completed", domains: [{ domainName: "mybakery.com", status: "completed" }] }, "mybakery.com"), { state: "completed", error: null });
  const f = orderState({ status: "failed", domains: [{ domainName: "mybakery.com", status: "failed", error: { message: "Registry said no" } }] }, "mybakery.com");
  assert.equal(f.state, "failed");
  assert.equal(f.error, "Registry said no");
  assert.equal(orderState({ status: "completed", domains: [{ domainName: "mybakery.com", status: "refunded" }] }, "mybakery.com").state, "failed");
});

test("DNS waits: slower rechecks, up to 3 days", () => {
  assert.equal(recheckDelayMs("awaiting_external_verification", 0, "dns"), 60_000);
  assert.equal(recheckDelayMs("awaiting_external_verification", 3600_000, "dns"), 300_000);
  assert.equal(recheckDelayMs("awaiting_external_verification", 12 * 3600_000, "dns"), 900_000);
  assert.equal(maxWaitMs("awaiting_external_verification", "dns"), 3 * 24 * 3600_000);
  assert.equal(maxWaitMs("awaiting_external_verification"), 45 * 60_000, "default unchanged");
});

test("the domain step runs only when the plan has a domain, and fits the tick", () => {
  const withDomain = inferSetupPlan({ siteType: "business", needsAccounts: "no", needsEmail: "no", needsPayments: "no", hasDomain: "yes", domain: "mybakery.com" });
  assert.ok(stepsForPlan(withDomain).some((s) => s.key === "configure_domain"));
  const without = inferSetupPlan({ siteType: "business", needsAccounts: "no", needsEmail: "no", needsPayments: "no", hasDomain: "no" });
  assert.ok(!stepsForPlan(without).some((s) => s.key === "configure_domain"));
  const def = STEP_DEFINITIONS.find((d) => d.key === "configure_domain")!;
  assert.ok(def.timeoutMs <= 60_000);
  assert.ok(!def.requiresApproval, "connecting a domain the user owns needs no approval; buying one does");
});

test("Stage 7a tools: domains live, email (7b) not advertised yet, nothing 'sensitive' live", () => {
  assert.equal(MAGIC_MCP_LIVE_STAGE, 7);
  const live = new Set(liveTools().map((t) => t.name));
  for (const n of ["magic_check_domain_availability", "magic_connect_domain", "magic_check_dns"]) assert.ok(live.has(n), n);
  for (const n of ["magic_configure_email", "magic_verify_email_domain", "magic_send_test_email"]) assert.ok(!live.has(n), n);
  assert.ok(!MAGIC_TOOLS.some((t) => t.stage <= MAGIC_MCP_LIVE_STAGE && t.sensitivity === "sensitive"));
  assert.equal(stageLabel(7.5), "7b");
  assert.equal(stageLabel(8), "8");
  const avail = liveTools().find((t) => t.name === "magic_check_domain_availability")!;
  assert.equal(avail.readOnly, true);
  assert.match(avail.description, /Never ask the user for their address/);
});
