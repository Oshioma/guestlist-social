// Stage 10 accessibility + mobile check for every Magic page.
//
// Runs against a `next start` server built with the fake Supabase env (see
// scripts/magic-test-a11y.sh, which seeds the database and starts everything).
// For each page, at phone (390×844) and desktop (1280×900) sizes:
//   • axe-core WCAG 2.1 A/AA rules — serious/critical violations fail the run
//   • no sideways scrolling on the phone (page wider than the screen)
//   • every tap target in the main content is at least 24×24 CSS px (WCAG 2.5.8)
//   • a screenshot, saved to $A11Y_OUT for a person to look through
import { chromium } from "playwright";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
const BASE = process.env.A11Y_BASE ?? "http://127.0.0.1:3100";
const OUT = process.env.A11Y_OUT ?? "test-results/magic-a11y";
const ids = JSON.parse(process.env.A11Y_IDS ?? "{}");
mkdirSync(OUT, { recursive: true });

const P = ids.project;
const PAGES = [
  // public
  ["landing", "/magic", false],
  ["start", "/magic/start", false],
  ["sign-in", "/magic/sign-in", false],
  ["help", "/magic/help", false],
  ["unavailable", "/magic/unavailable", false],
  // signed in
  ["dashboard", "/magic/dashboard", true],
  ["projects", "/magic/projects", true],
  ["new-project", "/magic/projects/new", true],
  ["onboarding", "/magic/onboarding", true],
  ["connect", "/magic/connect", true],
  ["claude", "/magic/claude", true],
  ["settings", "/magic/settings", true],
  ["billing", "/magic/billing", true],
  ["project", `/magic/projects/${P}`, true],
  ["infrastructure", `/magic/projects/${P}/infrastructure`, true],
  ["deployments", `/magic/projects/${P}/deployments`, true],
  ["database", `/magic/projects/${P}/database`, true],
  ["domains", `/magic/projects/${P}/domains`, true],
  ["email", `/magic/projects/${P}/email`, true],
  ["health", `/magic/projects/${P}/health`, true],
  ["security", `/magic/projects/${P}/security`, true],
  ["backups", `/magic/projects/${P}/backups`, true],
  ["costs", `/magic/projects/${P}/costs`, true],
  ["payments", `/magic/projects/${P}/payments`, true],
  ["activity", `/magic/projects/${P}/activity`, true],
  ["approval", `/magic/approvals/${ids.approval}`, true],
  ["admin", "/magic/admin", true],
  ["admin-accounts", "/magic/admin/accounts", true],
  ["admin-account", `/magic/admin/accounts/${ids.account}`, true],
];

const SIZES = [
  { name: "phone", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
  { name: "desktop", viewport: { width: 1280, height: 900 } },
];

// The Supabase SSR cookie for the fake project at 127.0.0.1 ("sb-127-auth-token").
const session = {
  access_token: "e2e-session-A",
  refresh_token: "e2e-refresh-A",
  token_type: "bearer",
  expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600 * 24,
  user: { id: "00000000-0000-0000-0000-00000000e2a1", aud: "authenticated", role: "authenticated", email: "a@e2e.test" },
};
const cookieValue = "base64-" + Buffer.from(JSON.stringify(session)).toString("base64url");

// A11Y_CHROMIUM points at a preinstalled Chromium when Playwright's own download isn't there.
const launch = process.env.A11Y_CHROMIUM ? { executablePath: process.env.A11Y_CHROMIUM, args: ["--headless=new", "--no-sandbox"] } : {};
const browser = await chromium.launch(launch);
const problems = [];
const summary = [];

for (const size of SIZES) {
  const context = await browser.newContext({ viewport: size.viewport, isMobile: size.isMobile, hasTouch: size.hasTouch, deviceScaleFactor: 1 });
  for (const [name, path, signedIn] of PAGES) {
    await context.clearCookies();
    if (signedIn) await context.addCookies([{ name: "sb-127-auth-token", value: cookieValue, url: BASE }]);
    const page = await context.newPage();
    const res = await page.goto(BASE + path, { waitUntil: "networkidle" }).catch((e) => ({ status: () => 0, error: e }));
    const status = res?.status?.() ?? 0;
    const landed = new URL(page.url()).pathname;
    if (status >= 500 || status === 0) {
      problems.push(`${size.name} ${name}: HTTP ${status}`);
      await page.close();
      continue;
    }
    if (signedIn && landed.startsWith("/magic/sign-in")) problems.push(`${size.name} ${name}: bounced to sign-in (session not accepted)`);
    await page.addScriptTag({ content: AXE });
    const result = await page.evaluate(async () => {
      // eslint-disable-next-line no-undef
      const r = await axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] }, resultTypes: ["violations"] });
      return r.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.slice(0, 4).map((n) => n.target.join(" ")) }));
    });
    const layout = await page.evaluate(() => {
      const wide = document.documentElement.scrollWidth - window.innerWidth;
      const offenders = wide > 1
        ? [...document.querySelectorAll("body *")]
            .filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1 && getComputedStyle(el).position !== "fixed")
            .filter((el) => !el.closest("[data-scroll-x], pre, table, .overflow-x-auto"))
            .slice(0, 5)
            .map((el) => `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}.${[...el.classList].slice(0, 3).join(".")}`)
        : [];
      const small = [...document.querySelectorAll("main a[href], main button, main [role=button], main input:not([type=hidden]), main select")]
        .filter((el) => {
          const r = el.getBoundingClientRect();
          if (!r.width || !r.height) return false;
          if (el.tagName === "A" && getComputedStyle(el).display === "inline") return false; // links inside sentences are exempt
          return r.width < 24 || r.height < 24;
        })
        .slice(0, 5)
        .map((el) => `${el.tagName.toLowerCase()} "${(el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 30)}"`);
      return { wide, offenders, small };
    });
    const bad = result.filter((v) => v.impact === "serious" || v.impact === "critical");
    for (const v of bad) problems.push(`${size.name} ${name}: [${v.impact}] ${v.id} — ${v.help} @ ${v.nodes.join(" | ")}`);
    if (size.name === "phone" && layout.wide > 1 && layout.offenders.length) problems.push(`${size.name} ${name}: page scrolls sideways by ${layout.wide}px (${layout.offenders.join(", ")})`);
    if (size.name === "phone" && layout.small.length) problems.push(`${size.name} ${name}: small tap targets: ${layout.small.join(", ")}`);
    summary.push({ size: size.name, name, status, landed, violations: result, layout });
    await page.screenshot({ path: `${OUT}/${size.name}-${name}.png`, fullPage: true });
    await page.close();
  }
  await context.close();
}
await browser.close();

writeFileSync(`${OUT}/report.json`, JSON.stringify(summary, null, 2));
console.log(`checked ${PAGES.length} pages × ${SIZES.length} sizes; screenshots in ${OUT}`);
if (problems.length) {
  console.log(`\n${problems.length} problem(s):\n` + problems.map((p) => "  ✗ " + p).join("\n"));
  process.exit(1);
}
console.log("no serious accessibility or mobile layout problems");
