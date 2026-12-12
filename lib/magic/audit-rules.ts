// Security audit rules (Stage 8b), pure: each source's raw answer goes in,
// findings come out. The server module fetches; this module judges, so every
// rule is unit-tested without network access.
//
// Codes are prefixed by source (gh., vercel., sb., web., email.) so a source
// that couldn't be checked never resolves another source's findings.

export type Severity = "info" | "low" | "medium" | "high" | "critical";
export type AuditFinding = { code: string; severity: Severity; title: string; description: string };
export type AuditSourceKey = "github" | "vercel" | "supabase" | "website" | "email" | "database";
export type AuditSource = { key: AuditSourceKey; label: string; status: "checked" | "skipped" | "unknown"; note: string | null };

export const SOURCE_PREFIX: Record<AuditSourceKey, string> = {
  github: "gh.",
  vercel: "vercel.",
  supabase: "sb.",
  website: "web.",
  email: "email.",
  database: "db.",
};

export const SEVERITY_ORDER: Severity[] = ["critical", "high", "medium", "low", "info"];

export function sortFindings<T extends { severity: Severity }>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
}

// ── GitHub ──────────────────────────────────────────────────────────────────

type ToggleStatus = { status?: string } | null | undefined;
export type RepoSecurity = {
  private: boolean;
  securityAndAnalysis?: { secret_scanning?: ToggleStatus; secret_scanning_push_protection?: ToggleStatus; dependabot_security_updates?: ToggleStatus } | null;
  /** true = Dependabot alerts on, false = off, null = couldn't tell (permissions). */
  vulnerabilityAlerts: boolean | null;
};

export function repoFindings(r: RepoSecurity): AuditFinding[] {
  const out: AuditFinding[] = [];
  if (!r.private) {
    out.push({
      code: "gh.public_repo",
      severity: "low",
      title: "The website's code is public",
      description: "Anyone can read the repository. That's fine for open-source code, but never commit keys or passwords to it: keep them in Vercel's environment variables.",
    });
  }
  if (r.vulnerabilityAlerts === false) {
    out.push({
      code: "gh.dependabot_alerts_off",
      severity: "low",
      title: "Alerts for vulnerable packages are off",
      description: "GitHub can warn you when a package the website uses has a known security hole. Turn on Dependabot alerts in the repository's Settings → Code security.",
    });
  }
  const ss = r.securityAndAnalysis?.secret_scanning?.status;
  if (ss === "disabled") {
    out.push({
      code: "gh.secret_scanning_off",
      severity: "info",
      title: "Secret scanning is off",
      description: "GitHub can spot keys accidentally committed to the code. Turn on secret scanning in the repository's Settings → Code security, if your plan includes it.",
    });
  }
  return out;
}

// ── Vercel ──────────────────────────────────────────────────────────────────

const PUBLIC_SECRET_RE = /^NEXT_PUBLIC_.*(SECRET|SERVICE_ROLE|PRIVATE|PASSWORD|_TOKEN$|ACCESS_KEY|WEBHOOK)/i;
const PUBLIC_SAFE_RE = /(ANON_KEY|PUBLISHABLE|PUBLIC_KEY|_URL$|SITE_KEY|MEASUREMENT_ID)$/i;
const SECRETISH_RE = /(SECRET|PRIVATE|PASSWORD|TOKEN|API_KEY|SERVICE_ROLE|_KEY$)/i;

export function envFindings(envs: readonly { key: string; type: string; targets: readonly string[] }[]): AuditFinding[] {
  const out: AuditFinding[] = [];
  const exposed = envs.filter((e) => PUBLIC_SECRET_RE.test(e.key) && !PUBLIC_SAFE_RE.test(e.key)).map((e) => e.key);
  if (exposed.length) {
    out.push({
      code: "vercel.public_secret_env",
      severity: "high",
      title: "A secret may be visible in the browser",
      description: `Settings starting NEXT_PUBLIC_ are sent to every visitor's browser: ${exposed.slice(0, 5).join(", ")}. If any holds a secret, create a new key with the provider, store it without the NEXT_PUBLIC_ prefix, and update the code.`,
    });
  }
  const plain = envs.filter((e) => e.type === "plain" && SECRETISH_RE.test(e.key) && !e.key.startsWith("NEXT_PUBLIC_")).map((e) => e.key);
  if (plain.length) {
    out.push({
      code: "vercel.plain_secret_env",
      severity: "medium",
      title: "A secret is stored as plain text on Vercel",
      description: `These settings look like secrets but are stored as plain text, readable by anyone on the Vercel team: ${plain.slice(0, 5).join(", ")}. Re-add them as Sensitive in Vercel → Settings → Environment Variables.`,
    });
  }
  return out;
}

/** Preview deployments open to anyone with the link (no Vercel Authentication or password). */
export function deploymentProtectionFindings(p: { ssoProtection: unknown; passwordProtection: unknown }): AuditFinding[] {
  if (p.ssoProtection != null || p.passwordProtection != null) return [];
  return [
    {
      code: "vercel.previews_unprotected",
      severity: "low",
      title: "Preview versions are open to anyone with the link",
      description: "Every test version Vercel builds gets its own address. Turn on Vercel Authentication (Settings → Deployment Protection) so only your team can open them.",
    },
  ];
}

// ── Supabase ────────────────────────────────────────────────────────────────

export type AdvisorLint = { name: string; title?: string; level?: string; description?: string; detail?: string; remediation?: string };

export function advisorFindings(lints: readonly AdvisorLint[]): AuditFinding[] {
  const groups = new Map<string, AdvisorLint[]>();
  for (const l of lints) {
    if (!l?.name || !/^[a-z0-9_]{1,80}$/i.test(l.name)) continue;
    const level = String(l.level ?? "").toUpperCase();
    if (level !== "ERROR" && level !== "WARN") continue;
    groups.set(l.name, [...(groups.get(l.name) ?? []), l]);
  }
  const out: AuditFinding[] = [];
  for (const [name, list] of groups) {
    const first = list[0];
    const details = list.map((l) => l.detail).filter((d): d is string => typeof d === "string").slice(0, 3);
    out.push({
      code: `sb.lint.${name}`,
      severity: list.some((l) => String(l.level).toUpperCase() === "ERROR") ? "high" : "medium",
      title: (first.title ?? name.replace(/_/g, " ")).slice(0, 200),
      description: [first.description, ...details, list.length > 3 ? `…and ${list.length - 3} more.` : null, first.remediation ? `How to fix: ${first.remediation}` : null]
        .filter(Boolean)
        .join(" ")
        .slice(0, 1000),
    });
  }
  return out;
}

export type AuthConfig = {
  mailer_autoconfirm?: boolean | null;
  password_min_length?: number | null;
  password_hibp_enabled?: boolean | null;
  site_url?: string | null;
  disable_signup?: boolean | null;
};

export function authFindings(c: AuthConfig): AuditFinding[] {
  const out: AuditFinding[] = [];
  if (c.disable_signup) return out; // nobody can sign up: the sign-up rules don't apply
  if (c.mailer_autoconfirm === true) {
    out.push({
      code: "sb.auth_autoconfirm",
      severity: "medium",
      title: "Sign-ups don't confirm their email address",
      description: "Anyone can sign up with someone else's email address. Turn on Confirm email in Supabase → Authentication → Sign In / Providers → Email.",
    });
  }
  if (typeof c.password_min_length === "number" && c.password_min_length < 8) {
    out.push({
      code: "sb.auth_short_passwords",
      severity: "medium",
      title: `Passwords can be as short as ${c.password_min_length} characters`,
      description: "Short passwords are easy to guess. Set the minimum length to at least 8 in Supabase → Authentication → Sign In / Providers → Email.",
    });
  }
  if (c.password_hibp_enabled === false) {
    out.push({
      code: "sb.auth_leaked_passwords",
      severity: "info",
      title: "Leaked passwords aren't blocked",
      description: "Supabase can refuse passwords that appeared in known data leaks (a Pro plan feature): Authentication → Sign In / Providers → Email → Prevent use of leaked passwords.",
    });
  }
  if (typeof c.site_url === "string" && /^https?:\/\/(localhost|127\.0\.0\.1)/i.test(c.site_url)) {
    out.push({
      code: "sb.auth_localhost_site_url",
      severity: "low",
      title: "Sign-in emails link to localhost",
      description: "The Site URL is a local address, so links in confirmation and password-reset emails won't work for visitors. Set it to the live website address.",
    });
  }
  return out;
}

// ── Live website ────────────────────────────────────────────────────────────

export function headerFindings(h: Record<string, string>): AuditFinding[] {
  const get = (k: string) => h[k.toLowerCase()] ?? "";
  const out: AuditFinding[] = [];
  if (!/max-age=\d+/i.test(get("strict-transport-security"))) {
    out.push({
      code: "web.no_hsts",
      severity: "low",
      title: "Browsers aren't told to always use HTTPS",
      description: "Add the Strict-Transport-Security header (e.g. in next.config headers) so browsers never load the site over plain HTTP.",
    });
  }
  if (get("x-content-type-options").toLowerCase() !== "nosniff") {
    out.push({
      code: "web.no_nosniff",
      severity: "low",
      title: "Missing X-Content-Type-Options: nosniff",
      description: "Without it, browsers may guess file types, which some attacks rely on. Add X-Content-Type-Options: nosniff to the site's headers.",
    });
  }
  const framing = get("x-frame-options") || (/frame-ancestors/i.test(get("content-security-policy")) ? "csp" : "");
  if (!framing) {
    out.push({
      code: "web.no_frame_protection",
      severity: "low",
      title: "Other sites can embed this website",
      description: "Pages could be shown inside another site to trick visitors into clicking. Add X-Frame-Options: DENY (or a Content-Security-Policy with frame-ancestors).",
    });
  }
  if (!get("referrer-policy")) {
    out.push({
      code: "web.no_referrer_policy",
      severity: "info",
      title: "No Referrer-Policy header",
      description: "Add Referrer-Policy: strict-origin-when-cross-origin so full page addresses aren't shared with other sites.",
    });
  }
  return out;
}

// ── Email domain ────────────────────────────────────────────────────────────

export function emailDnsFindings(d: { domain: string; apexTxt: readonly string[]; dmarc: readonly string[]; hasMx: boolean; sendsEmail: boolean }): AuditFinding[] {
  const out: AuditFinding[] = [];
  const dmarc = d.dmarc.find((v) => /^v=dmarc1/i.test(v.trim()));
  if (!dmarc) {
    out.push({
      code: "email.no_dmarc",
      severity: d.sendsEmail || d.hasMx ? "medium" : "low",
      title: `${d.domain} has no DMARC policy`,
      description: `Without DMARC, anyone can send email pretending to be @${d.domain}, and real emails are more likely to land in spam. Add a TXT record at _dmarc.${d.domain}, e.g. "v=DMARC1; p=none; rua=mailto:you@${d.domain}" and tighten it later.`,
    });
  } else if (/;\s*p=none/i.test(dmarc) && d.sendsEmail) {
    out.push({
      code: "email.dmarc_none",
      severity: "info",
      title: "The DMARC policy only monitors",
      description: "p=none reports spoofed email but doesn't stop it. Once your real email passes, change it to p=quarantine.",
    });
  }
  const spf = d.apexTxt.filter((v) => /^v=spf1/i.test(v.trim()));
  if (spf.length > 1) {
    out.push({
      code: "email.multiple_spf",
      severity: "medium",
      title: `${d.domain} has more than one SPF record`,
      description: "Mail servers treat two SPF records as an error, so email may be rejected. Merge them into a single v=spf1 record.",
    });
  } else if (!spf.length && d.hasMx) {
    out.push({
      code: "email.no_spf",
      severity: "low",
      title: `${d.domain} has no SPF record`,
      description: "SPF lists who may send email for the domain. Your email provider's setup guide gives the record to add (a TXT record starting v=spf1).",
    });
  }
  return out;
}

export function auditHeadline(findings: readonly AuditFinding[]): string {
  const bad = findings.filter((f) => f.severity === "critical" || f.severity === "high").length;
  const med = findings.filter((f) => f.severity === "medium").length;
  if (!findings.length) return "No security problems found in what Magic could check.";
  if (bad) return `${bad} serious problem${bad === 1 ? "" : "s"} to fix${med ? `, plus ${med} worth fixing` : ""}.`;
  if (med) return `${med} problem${med === 1 ? "" : "s"} worth fixing; nothing serious.`;
  return "Only minor suggestions; nothing urgent.";
}
