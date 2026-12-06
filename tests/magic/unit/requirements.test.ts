import { test } from "node:test";
import assert from "node:assert/strict";
import { inferSetupPlan, nextUnansweredStep, requirementsSchema, slugify, type Requirements } from "@/lib/magic/requirements";
import { stepsForPlan } from "@/lib/magic/workflow/definition";

const need = (plan: ReturnType<typeof inferSetupPlan>, p: string) => plan.services.find((s) => s.provider === p)?.necessity;

test("static business site provisions only GitHub + Vercel", () => {
  const plan = inferSetupPlan({ siteType: "business", needsAccounts: "no", needsEmail: "no", needsPayments: "no", hasDomain: "no" });
  assert.equal(plan.template, "static-business");
  assert.equal(need(plan, "github"), "required");
  assert.equal(need(plan, "vercel"), "required");
  assert.equal(need(plan, "supabase"), "not_needed");
  assert.equal(need(plan, "resend"), "not_needed");
  assert.equal(need(plan, "stripe"), undefined);
  assert.equal(plan.domainWorkflow, "vercel_url");
  assert.deepEqual(plan.features, { auth: false, database: false, email: false, payments: false });
});

test("booking site gets a database, auth emails recommended, booking template", () => {
  const plan = inferSetupPlan({ siteType: "booking", needsAccounts: "yes", needsEmail: "no", needsPayments: "no" });
  assert.equal(plan.template, "booking");
  assert.equal(need(plan, "supabase"), "required");
  assert.equal(need(plan, "resend"), "recommended");
  assert.equal(plan.features.auth, true);
});

test("'unsure' never provisions a service on its own", () => {
  const plan = inferSetupPlan({ siteType: "personal", needsAccounts: "unsure", needsEmail: "unsure", needsPayments: "unsure" });
  assert.equal(need(plan, "supabase"), "optional");
  assert.equal(need(plan, "resend"), "not_needed");
  assert.equal(need(plan, "stripe"), "optional");
  assert.equal(plan.features.database, false);
});

test("payments yes → Stripe required; email yes → Resend required", () => {
  const plan = inferSetupPlan({ siteType: "shop", needsAccounts: "no", needsEmail: "yes", needsPayments: "yes" });
  assert.equal(need(plan, "stripe"), "required");
  assert.equal(need(plan, "resend"), "required");
  assert.equal(need(plan, "supabase"), "required"); // shops store orders
});

test("Cloudflare is never part of a plan", () => {
  for (const siteType of ["business", "shop", "booking", "social", "membership", "saas", "personal", "other"] as const) {
    const plan = inferSetupPlan({ siteType, hasDomain: "yes", domain: "example.com", needsAccounts: "yes", needsEmail: "yes", needsPayments: "yes" });
    assert.ok(plan.services.every((s) => ["github", "vercel", "supabase", "resend", "stripe"].includes(s.provider)));
  }
});

test("owning a domain starts in the external-DNS workflow until nameservers are known", () => {
  const plan = inferSetupPlan({ siteType: "business", hasDomain: "yes", domain: "mybakery.com", needsAccounts: "no", needsEmail: "no", needsPayments: "no" });
  assert.equal(plan.domainWorkflow, "external_dns");
  assert.equal(plan.domain, "mybakery.com");
  assert.ok(stepsForPlan(plan).some((s) => s.key === "configure_domain"));
});

test("workflow steps follow the plan", () => {
  const staticPlan = inferSetupPlan({ siteType: "business", needsAccounts: "no", needsEmail: "no", needsPayments: "no", hasDomain: "no" });
  const keys = stepsForPlan(staticPlan).map((s) => s.key);
  assert.ok(!keys.includes("create_database"));
  assert.ok(!keys.includes("configure_domain"));
  assert.ok(keys.includes("deploy"));
  assert.equal(keys[keys.length - 1], "complete");
});

test("next unanswered step resumes at the first gap", () => {
  const r: Requirements = { siteType: "shop", name: "Shop" };
  assert.equal(nextUnansweredStep(r), "description");
  assert.equal(nextUnansweredStep({ ...r, description: "", hasDomain: "yes" }), "domain");
  assert.equal(
    nextUnansweredStep({ ...r, description: "x", hasDomain: "no", needsAccounts: "no", needsEmail: "no", needsPayments: "no" }),
    "review"
  );
});

test("schema rejects unknown keys and bad domains, normalises good ones", () => {
  const strict = requirementsSchema.strict().partial();
  assert.equal(strict.safeParse({ evil: 1 }).success, false);
  assert.equal(strict.safeParse({ siteType: "rocket" }).success, false);
  assert.equal(strict.safeParse({ domain: "http://127.0.0.1" }).success, false);
  const ok = strict.safeParse({ domain: "https://WWW.MyBakery.com/about" });
  assert.ok(ok.success);
  assert.equal(ok.data.domain, "www.mybakery.com");
});

test("slugify", () => {
  assert.equal(slugify("Café Délice!"), "cafe-delice");
  assert.equal(slugify("   "), "website");
});
