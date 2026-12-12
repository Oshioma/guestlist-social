import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canonicalRedirects,
  dropCnameShadows,
  findConflicts,
  migrationGaps,
  planMigration,
  recordsFromAnswers,
  relName,
  sameRecord,
  snapshotQueries,
  vercelRecordBody,
} from "@/lib/magic/dns-ops";
import {
  advisorFindings,
  auditHeadline,
  authFindings,
  deploymentProtectionFindings,
  emailDnsFindings,
  envFindings,
  headerFindings,
  repoFindings,
  sortFindings,
} from "@/lib/magic/audit-rules";
import { dbBackupNote, diffSnapshot, parseDbBackups, parseSnapshot, snapshotSummary, validatePitrTarget, type ConfigSnapshot } from "@/lib/magic/backup-plan";
import { monthToDate, parseFocusCharges, summariseCharges } from "@/lib/magic/costs";
import { fixesFor } from "@/lib/magic/server/dns";
import { liveTools } from "@/lib/magic/mcp/tools";
import { MAGIC_MCP_LIVE_STAGE, MAGIC_TOOLS } from "@/lib/magic/mcp/catalog";

// ── DNS ─────────────────────────────────────────────────────────────────────

test("snapshot covers the apex, www, email and Magic's own names; underscore names only ask CNAME/TXT", () => {
  const q = snapshotQueries("example.com", ["shop.example.com", "_acme.example.com", "evil.other.com"]);
  const at = (name: string) => q.filter((x) => x.name === name).map((x) => x.type).sort();
  assert.deepEqual(at(""), ["A", "AAAA", "CAA", "MX", "NS", "TXT"]);
  assert.ok(at("www").includes("CNAME"));
  assert.deepEqual(at("_dmarc"), ["CNAME", "TXT"]);
  assert.deepEqual(at("resend._domainkey"), ["CNAME", "TXT"]);
  assert.ok(at("shop").length > 0, "names Magic knows are included");
  assert.ok(!q.some((x) => x.fqdn.includes("other.com")), "names outside the zone are ignored");
  assert.equal(q.find((x) => x.name === "www")!.fqdn, "www.example.com");
});

test("relName: relative names, apex and out-of-zone", () => {
  assert.equal(relName("example.com", "example.com"), "");
  assert.equal(relName("@", "example.com"), "");
  assert.equal(relName("www.example.com.", "example.com"), "www");
  assert.equal(relName("www", "example.com"), "www");
  assert.equal(relName("www.other.com", "example.com"), null);
});

test("DoH answers become records; MX keeps its priority; CNAME shadows are dropped", () => {
  assert.deepEqual(recordsFromAnswers("", "MX", ["10 MX1.Mail.com.", "junk"]), [{ type: "MX", name: "", value: "mx1.mail.com", priority: 10 }]);
  assert.deepEqual(recordsFromAnswers("", "TXT", ["v=spf1 include:Mail.com ~all"]), [{ type: "TXT", name: "", value: "v=spf1 include:Mail.com ~all" }]);
  const recs = dropCnameShadows([
    { type: "CNAME", name: "www", value: "cname.vercel-dns.com" },
    { type: "A", name: "www", value: "76.76.21.21" },
    { type: "A", name: "", value: "1.2.3.4" },
  ]);
  assert.deepEqual(recs.map((r) => `${r.type}:${r.name}`), ["CNAME:www", "A:"]);
});

test("migration plan: copies email records, skips apex NS and connected addresses, warns honestly", () => {
  const snap = [
    { type: "NS", name: "", value: "ns1.registrar.com" },
    { type: "A", name: "", value: "1.2.3.4" },
    { type: "CNAME", name: "www", value: "old.host.com" },
    { type: "MX", name: "", value: "mx.mail.com", priority: 10 },
    { type: "MX", name: "", value: "mx.mail.com", priority: 10 },
    { type: "TXT", name: "_dmarc", value: "v=DMARC1; p=none" },
    { type: "TXT", name: "", value: "google-site-verification=abc" },
  ];
  const p = planMigration("example.com", snap, { connectedNames: ["", "www"] });
  assert.deepEqual(p.copy.map((r) => `${r.type}:${r.name}`), ["MX:", "TXT:_dmarc", "TXT:"]);
  assert.equal(p.skipped.length, 3);
  assert.equal(p.emailRecords, 2);
  assert.ok(p.warnings.some((w) => /can't list every record/.test(w)));
  assert.ok(p.warnings.some((w) => /email stops arriving/.test(w)));
  // Without connected names, the old A record is preserved (copied), not dropped.
  assert.ok(planMigration("example.com", snap).copy.some((r) => r.type === "A"));
});

test("after the move: missing records are found, email ones are critical, apex NS is ignored", () => {
  const before = [
    { type: "NS", name: "", value: "ns1.registrar.com" },
    { type: "MX", name: "", value: "mx.mail.com", priority: 10 },
    { type: "A", name: "shop", value: "5.6.7.8" },
  ];
  const after = [{ type: "MX", name: "", value: "mx.mail.com." }];
  const gaps = migrationGaps(before, after);
  assert.deepEqual(gaps.missing.map((r) => r.name), ["shop"]);
  assert.equal(gaps.critical.length, 0);
  const lostMail = migrationGaps(before, []);
  assert.equal(lostMail.critical[0].type, "MX");
});

test("Vercel record bodies: MX priority, TTL floor of 60", () => {
  assert.deepEqual(vercelRecordBody({ type: "MX", name: "", value: "mx.mail.com", priority: 5, ttl: 10 }), { name: "", type: "MX", ttl: 60, comment: "Copied by Magic Setup", value: "mx.mail.com", mxPriority: 5 });
  assert.equal(vercelRecordBody({ type: "TXT", name: "x", value: "v" }).ttl, 300);
});

test("sameRecord ignores case, trailing dots and TXT quotes", () => {
  assert.ok(sameRecord({ type: "cname", name: "www", value: "A.B.com." }, { type: "CNAME", name: "WWW", value: "a.b.com" }));
  assert.ok(sameRecord({ type: "TXT", name: "", value: '"v=spf1 -all"' }, { type: "TXT", name: "", value: "v=spf1 -all" }));
  assert.ok(!sameRecord({ type: "A", name: "", value: "1.1.1.1" }, { type: "A", name: "", value: "1.1.1.2" }));
});

test("conflicts: a different address record blocks; the right one doesn't; extras get deleted", () => {
  const zone = [
    { id: "rec_1", name: "", type: "A", value: "1.2.3.4" },
    { id: "rec_2", name: "", type: "A", value: "1.2.3.5" },
    { id: "rec_3", name: "www", type: "CNAME", value: "cname.vercel-dns.com" },
    { id: "rec_4", name: "", type: "MX", value: "mx.mail.com" },
  ];
  const wanted = [
    { type: "A" as const, name: "", value: "76.76.21.21", fqdn: "example.com" },
    { type: "CNAME" as const, name: "www", value: "cname.vercel-dns.com", fqdn: "www.example.com" },
  ];
  const c = findConflicts(zone, wanted);
  assert.deepEqual(c.map((x) => x.existing.id), ["rec_1", "rec_2"]);
  const fixes = fixesFor(c);
  assert.deepEqual(fixes.map((f) => f.action), ["update", "delete"]);
  assert.equal(fixes[0].new_value, "76.76.21.21");
  assert.equal(findConflicts([{ id: "r", name: "", type: "A", value: "76.76.21.21" }], wanted).length, 0);
});

test("redirect plan: primary serves, partner redirects; unknown primary refused", () => {
  assert.deepEqual(canonicalRedirects(["example.com", "www.example.com"], "www.example.com"), [
    { host: "www.example.com", redirect: null, code: null },
    { host: "example.com", redirect: "www.example.com", code: 308 },
  ]);
  assert.deepEqual(canonicalRedirects(["example.com"], "example.com", 301), [{ host: "example.com", redirect: null, code: null }]);
  assert.throws(() => canonicalRedirects(["example.com"], "evil.com"));
});

// ── Security audit rules ────────────────────────────────────────────────────

test("repo rules: public repo, Dependabot off, secret scanning off; unknown stays silent", () => {
  assert.deepEqual(repoFindings({ private: true, securityAndAnalysis: null, vulnerabilityAlerts: null }), []);
  const codes = repoFindings({ private: false, securityAndAnalysis: { secret_scanning: { status: "disabled" } }, vulnerabilityAlerts: false }).map((f) => f.code);
  assert.deepEqual(codes, ["gh.public_repo", "gh.dependabot_alerts_off", "gh.secret_scanning_off"]);
});

test("env rules: NEXT_PUBLIC_ secrets are high, anon/publishable keys are fine, plain secrets flagged", () => {
  const f = envFindings([
    { key: "NEXT_PUBLIC_SUPABASE_URL", type: "plain", targets: ["production"] },
    { key: "NEXT_PUBLIC_SUPABASE_ANON_KEY", type: "plain", targets: ["production"] },
    { key: "NEXT_PUBLIC_STRIPE_SECRET", type: "encrypted", targets: ["production"] },
    { key: "RESEND_API_KEY", type: "plain", targets: ["production"] },
    { key: "SUPABASE_SERVICE_ROLE_KEY", type: "encrypted", targets: ["production"] },
  ]);
  assert.deepEqual(f.map((x) => [x.code, x.severity]), [["vercel.public_secret_env", "high"], ["vercel.plain_secret_env", "medium"]]);
  assert.ok(f[0].description.includes("NEXT_PUBLIC_STRIPE_SECRET") && !f[0].description.includes("ANON_KEY"));
  assert.ok(f[1].description.includes("RESEND_API_KEY"));
  assert.deepEqual(envFindings([{ key: "NEXT_PUBLIC_SITE_NAME", type: "plain", targets: [] }]), []);
});

test("deployment protection: only flags when both are off", () => {
  assert.equal(deploymentProtectionFindings({ ssoProtection: null, passwordProtection: null }).length, 1);
  assert.equal(deploymentProtectionFindings({ ssoProtection: { deploymentType: "preview" }, passwordProtection: null }).length, 0);
});

test("Supabase advisor lints: grouped by name, ERROR=high, WARN=medium, INFO dropped, bad names ignored", () => {
  const f = advisorFindings([
    { name: "rls_disabled_in_public", title: "RLS Disabled in Public", level: "ERROR", detail: "Table public.a", remediation: "https://x" },
    { name: "rls_disabled_in_public", level: "ERROR", detail: "Table public.b" },
    { name: "function_search_path_mutable", title: "Function Search Path Mutable", level: "WARN" },
    { name: "unindexed_foreign_keys", level: "INFO" },
    { name: "bad name; drop", level: "ERROR" },
  ]);
  assert.deepEqual(f.map((x) => [x.code, x.severity]), [["sb.lint.rls_disabled_in_public", "high"], ["sb.lint.function_search_path_mutable", "medium"]]);
  assert.ok(f[0].description.includes("public.a") && f[0].description.includes("public.b"));
});

test("auth rules: autoconfirm, short passwords, leaked passwords, localhost site URL; no sign-ups = no rules", () => {
  const codes = authFindings({ mailer_autoconfirm: true, password_min_length: 6, password_hibp_enabled: false, site_url: "http://localhost:3000" }).map((f) => f.code);
  assert.deepEqual(codes, ["sb.auth_autoconfirm", "sb.auth_short_passwords", "sb.auth_leaked_passwords", "sb.auth_localhost_site_url"]);
  assert.deepEqual(authFindings({ mailer_autoconfirm: false, password_min_length: 10, password_hibp_enabled: true, site_url: "https://a.com" }), []);
  assert.deepEqual(authFindings({ disable_signup: true, mailer_autoconfirm: true }), []);
});

test("header rules", () => {
  assert.equal(headerFindings({}).length, 4);
  assert.deepEqual(
    headerFindings({ "strict-transport-security": "max-age=63072000", "x-content-type-options": "nosniff", "content-security-policy": "frame-ancestors 'none'", "referrer-policy": "no-referrer" }),
    []
  );
});

test("email DNS rules: DMARC missing/none, multiple SPF, missing SPF only with MX", () => {
  const codes = (d: Parameters<typeof emailDnsFindings>[0]) => emailDnsFindings(d).map((f) => f.code);
  assert.deepEqual(codes({ domain: "a.com", apexTxt: [], dmarc: [], hasMx: false, sendsEmail: false }), ["email.no_dmarc"]);
  assert.equal(emailDnsFindings({ domain: "a.com", apexTxt: [], dmarc: [], hasMx: true, sendsEmail: false })[0].severity, "medium");
  assert.deepEqual(codes({ domain: "a.com", apexTxt: ["v=spf1 a -all", "v=spf1 mx -all"], dmarc: ["v=DMARC1; p=none"], hasMx: true, sendsEmail: true }), ["email.dmarc_none", "email.multiple_spf"]);
  assert.deepEqual(codes({ domain: "a.com", apexTxt: [], dmarc: ["v=DMARC1; p=reject"], hasMx: true, sendsEmail: true }), ["email.no_spf"]);
  assert.deepEqual(codes({ domain: "a.com", apexTxt: ["v=spf1 -all"], dmarc: ["v=DMARC1; p=quarantine"], hasMx: true, sendsEmail: true }), []);
});

test("findings sort worst first and the headline matches", () => {
  const list = sortFindings([
    { code: "a", severity: "info" as const, title: "", description: "" },
    { code: "b", severity: "high" as const, title: "", description: "" },
    { code: "c", severity: "medium" as const, title: "", description: "" },
  ]);
  assert.deepEqual(list.map((f) => f.code), ["b", "c", "a"]);
  assert.match(auditHeadline(list), /1 serious problem to fix, plus 1/);
  assert.match(auditHeadline([]), /No security problems/);
});

// ── Backups ─────────────────────────────────────────────────────────────────

const snap = (over: Partial<ConfigSnapshot>): ConfigSnapshot => ({ version: 1, domains: [], dns: null, env: null, production: null, code: null, database: null, parts: [], ...over });

test("configuration snapshot: summary, parse, diff", () => {
  const then = snap({
    domains: [
      { hostname: "a.com", isCanonical: true, redirectTo: null },
      { hostname: "www.a.com", isCanonical: false, redirectTo: "a.com" },
    ],
    dns: { apex: "a.com", records: [{ type: "MX", name: "", value: "mx.mail.com", priority: 10 }] },
    env: [{ key: "A", targets: [], type: "encrypted" }, { key: "B", targets: [], type: "encrypted" }],
    database: { ref: "r", tables: [{ name: "posts", columns: 3, rls: true }, { name: "users", columns: 2, rls: true }] },
    production: { deploymentId: "dpl_1", createdAt: null, url: null },
    code: { repository: "o/r", branch: "main", commit: "abc1234", message: "m" },
  });
  assert.match(snapshotSummary(then), /2 domains, 1 DNS record, 2 setting names, 2 tables, commit abc1234/);
  assert.equal(parseSnapshot({ version: 2 }), null);
  assert.deepEqual(parseSnapshot(JSON.parse(JSON.stringify(then))), then);
  const now = snap({
    domains: [{ hostname: "a.com", isCanonical: false, redirectTo: "www.a.com" }],
    dns: { apex: "a.com", records: [] },
    env: [{ key: "A", targets: [], type: "encrypted" }, { key: "C", targets: [], type: "encrypted" }],
    database: { ref: "r", tables: [{ name: "posts", columns: 3, rls: true }] },
    production: { deploymentId: "dpl_2", createdAt: null, url: null },
    code: { repository: "o/r", branch: "main", commit: "def5678", message: "m" },
  });
  const d = diffSnapshot(then, now);
  assert.equal(d.domains.length, 2);
  assert.equal(d.dnsMissing.length, 1);
  assert.deepEqual(d.envMissing, ["B"]);
  assert.deepEqual(d.envAdded, ["C"]);
  assert.deepEqual(d.tablesMissing, ["users"]);
  assert.ok(d.productionChanged && d.codeChanged);
  // Parts missing on one side are not reported as lost.
  assert.deepEqual(diffSnapshot(then, snap({})).envMissing, []);
});

test("Supabase backups: parse, PITR window, honest notes", () => {
  const pitr = parseDbBackups(
    { pitr_enabled: true, walg_enabled: true, backups: [], physical_backup_data: { earliest_physical_backup_date_unix: 1000, latest_physical_backup_date_unix: 5000 } },
    "pro"
  );
  assert.deepEqual(pitr.window, { earliest: 1000, latest: 5000 });
  assert.match(dbBackupNote(pitr), /Point-in-time recovery is on/);
  assert.equal(validatePitrTarget(3000, pitr, 10_000), null);
  assert.match(validatePitrTarget(500, pitr, 10_000)!, /outside/);
  assert.match(validatePitrTarget(20_000, pitr, 10_000)!, /future/);
  assert.match(validatePitrTarget(3000.5, pitr, 10_000)!, /Choose/);

  const daily = parseDbBackups({ pitr_enabled: false, backups: [{ id: 1, status: "COMPLETED", inserted_at: "2026-12-10T00:00:00Z" }, { id: 2, status: "COMPLETED", inserted_at: "2026-12-11T00:00:00Z" }] }, "pro");
  assert.equal(daily.window, null);
  assert.equal(daily.backups[0].insertedAt, "2026-12-11T00:00:00Z");
  assert.match(dbBackupNote(daily), /daily backups \(2 available\)/);
  assert.match(validatePitrTarget(3000, daily)!, /isn't turned on/);
  assert.match(dbBackupNote(parseDbBackups({ backups: [] }, "free")), /no managed backups/);
});

// ── Costs ───────────────────────────────────────────────────────────────────

test("FOCUS charges: JSONL parsed, filtered to the project, summed by service", () => {
  const jsonl = [
    JSON.stringify({ BilledCost: 1.25, ServiceName: "Functions", BillingCurrency: "USD", Tags: { ProjectId: "prj_1", ProjectName: "site" } }),
    JSON.stringify({ BilledCost: 0.75, ServiceName: "Functions", Tags: { ProjectId: "prj_1" } }),
    JSON.stringify({ BilledCost: 3, ServiceName: "Bandwidth", Tags: { ProjectId: "prj_2" } }),
    JSON.stringify({ BilledCost: 20, ServiceName: "Pro plan" }),
    "not json",
    "",
  ].join("\n");
  const lines = parseFocusCharges(jsonl);
  assert.equal(lines.length, 4);
  const s = summariseCharges(lines, "prj_1");
  assert.equal(s.project, 2);
  assert.equal(s.account, 25);
  assert.deepEqual(s.byService, [{ service: "Functions", amount: 2 }]);
  assert.equal(parseFocusCharges({ BilledCost: 1, ServiceName: "X" }).length, 1);
  const m = monthToDate(new Date("2026-12-12T10:00:00Z"));
  assert.equal(m.from, "2026-12-01T00:00:00.000Z");
});

// ── MCP ─────────────────────────────────────────────────────────────────────

test("Stage 8b tools are live; approval tools write, read tools are read-only; inputs validated", () => {
  assert.equal(MAGIC_MCP_LIVE_STAGE, 8.5);
  const live = new Map(liveTools().map((t) => [t.name, t]));
  const read = ["magic_plan_nameserver_migration", "magic_security_audit", "magic_list_backups", "magic_plan_restore", "magic_get_costs"];
  const gated = ["magic_prepare_dns_move", "magic_replace_dns_records", "magic_configure_redirects", "magic_restore_database"];
  for (const n of read) assert.equal(live.get(n)?.scope, "magic:read", n);
  for (const n of [...gated, "magic_create_backup"]) assert.equal(live.get(n)?.scope, "magic:write", n);
  for (const n of gated) assert.equal(MAGIC_TOOLS.find((t) => t.name === n)?.sensitivity, "sensitive", n);
  const id = "6f1c1c1e-1d2b-4c3a-9e8f-0a1b2c3d4e5f";
  assert.equal(live.get("magic_restore_database")!.input.safeParse({ projectId: id, time: "yesterday" }).success, false);
  assert.equal(live.get("magic_restore_database")!.input.safeParse({ projectId: id, time: "2026-12-12T09:30:00Z" }).success, true);
  assert.equal(live.get("magic_plan_restore")!.input.safeParse({ projectId: id, snapshotId: "x" }).success, false);
  assert.equal(liveTools().length, MAGIC_TOOLS.length, "every catalogued tool is live at 8b");
});
