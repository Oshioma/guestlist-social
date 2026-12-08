import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeHostname,
  apexDomain,
  isApex,
  usesVercelNameservers,
  identifyDnsProvider,
  classifyDomainWorkflow,
  canonicalPair,
  missingRecords,
  isEmailRecord,
} from "@/lib/magic/domains";

test("normalizeHostname accepts real domains and rejects unsafe input", () => {
  assert.equal(normalizeHostname("Example.COM"), "example.com");
  assert.equal(normalizeHostname("https://shop.example.co.uk/path?q=1"), "shop.example.co.uk");
  assert.equal(normalizeHostname("example.com."), "example.com");
  for (const bad of ["localhost", "127.0.0.1", "http://user:pw@example.com", "example.com:8080", "[::1]", "intranet", "a..b.com", "-bad.com", "foo.local", "x.internal", ""]) {
    assert.equal(normalizeHostname(bad), null, bad);
  }
});

test("apex detection handles common multi-label suffixes", () => {
  assert.equal(apexDomain("www.example.com"), "example.com");
  assert.equal(apexDomain("www.shop.co.uk"), "shop.co.uk");
  assert.ok(isApex("example.com"));
  assert.ok(!isApex("www.example.com"));
});

test("Vercel nameservers → workflow C; anything else → B; no domain → A", () => {
  assert.ok(usesVercelNameservers(["ns1.vercel-dns.com", "ns2.vercel-dns.com."]));
  assert.ok(!usesVercelNameservers(["ns1.vercel-dns.com", "ns1.domaincontrol.com"]));
  assert.ok(!usesVercelNameservers([]));
  assert.equal(classifyDomainWorkflow({ hasDomain: false }), "vercel_url");
  assert.equal(classifyDomainWorkflow({ hasDomain: true, nameservers: ["ns1.vercel-dns.com", "ns2.vercel-dns.com"] }), "vercel_dns");
  assert.equal(classifyDomainWorkflow({ hasDomain: true, nameservers: ["dns1.registrar-servers.com"] }), "external_dns");
  assert.equal(classifyDomainWorkflow({ hasDomain: true }), "external_dns");
});

test("DNS provider identification", () => {
  assert.equal(identifyDnsProvider(["ns07.domaincontrol.com"])?.label, "GoDaddy");
  assert.equal(identifyDnsProvider(["dns1.registrar-servers.com"])?.label, "Namecheap");
  assert.equal(identifyDnsProvider(["ns-123.awsdns-45.org"])?.label, "Amazon Route 53");
  assert.equal(identifyDnsProvider(["ns.unknown-host.example"]), null);
});

test("canonical apex/www pair", () => {
  assert.deepEqual(canonicalPair("example.com"), { canonical: "example.com", redirectFrom: "www.example.com" });
  assert.deepEqual(canonicalPair("www.example.com", "www"), { canonical: "www.example.com", redirectFrom: "example.com" });
  assert.deepEqual(canonicalPair("shop.example.com"), { canonical: "shop.example.com", redirectFrom: null });
});

test("nameserver migration safety: missing records are reported, email records recognised", () => {
  const before = [
    { type: "MX", name: "example.com", value: "aspmx.l.google.com.", priority: 1 },
    { type: "TXT", name: "example.com", value: "v=spf1 include:_spf.google.com ~all" },
    { type: "TXT", name: "google._domainkey.example.com", value: "v=DKIM1; k=rsa; p=abc" },
    { type: "A", name: "example.com", value: "1.2.3.4" },
  ];
  const after = [
    { type: "mx", name: "EXAMPLE.com.", value: "aspmx.l.google.com" },
    { type: "A", name: "example.com", value: "76.76.21.21" },
  ];
  const missing = missingRecords(before, after);
  assert.equal(missing.length, 3);
  assert.ok(missing.some((r) => r.type === "A"));
  assert.equal(missing.filter(isEmailRecord).length, 2);
  assert.ok(isEmailRecord({ type: "TXT", name: "_dmarc.example.com", value: "v=DMARC1; p=none" }));
  assert.ok(!isEmailRecord({ type: "TXT", name: "example.com", value: "google-site-verification=xyz" }));
});
