// Magic maintenance (Stage 8a): pure logic shared by the health check,
// diagnosis and repair planning. No I/O here, so it is unit-tested directly.
//
// Vocabulary
//   check   — one observation about one part of a website (ok/warn/fail/unknown)
//   repair  — something Magic can do about a failing check. Each repair has a
//             `mode`:
//               auto     — safe, idempotent, nothing is removed or replaced
//                          (redeploy the latest code, re-check DNS/email,
//                          continue an unfinished setup). Runs when asked.
//               approval — changes what the live website serves or wakes a
//                          paused database. Magic only *asks*; a person
//                          approves on /magic/approvals/[id].
//               manual   — only the person can do it (reconnect an account).

export type CheckStatus = "ok" | "warn" | "fail" | "unknown";

export type HealthArea = "accounts" | "repository" | "hosting" | "website" | "domains" | "database" | "email" | "setup";

export type RepairKind =
  | "redeploy"
  | "rollback"
  | "undo_rollback"
  | "restore_database"
  | "continue_database_setup"
  | "recheck_domains"
  | "recheck_email"
  | "resume_setup"
  | "reconnect";

export type HealthCheck = {
  key: string;
  area: HealthArea;
  status: CheckStatus;
  title: string;
  detail: string;
  /** Repairs that address this check, in the order Magic suggests them. */
  repairs?: RepairKind[];
  /** Extra facts for repairs (deployment ids, provider names). Never secrets. */
  facts?: Record<string, string | number | boolean | null>;
};

export type HealthReport = {
  runId: string | null;
  checkedAt: string;
  overall: CheckStatus;
  checks: HealthCheck[];
};

export type RepairMode = "auto" | "approval" | "manual";

export const REPAIRS: Record<RepairKind, { mode: RepairMode; title: string; explain: string }> = {
  redeploy: {
    mode: "auto",
    title: "Publish the latest code again",
    explain: "Starts a fresh deployment of the latest code on the main branch. The current live version keeps serving until the new one is ready.",
  },
  rollback: {
    mode: "approval",
    title: "Roll back to the previous working version",
    explain:
      "Points the live website at an earlier deployment that worked. Vercel then stops publishing new code to the live site automatically until you undo the rollback.",
  },
  undo_rollback: {
    mode: "approval",
    title: "Undo the rollback",
    explain: "Puts the newest working deployment back on the live website and turns automatic publishing back on.",
  },
  restore_database: {
    mode: "approval",
    title: "Wake the paused database",
    explain:
      "Asks Supabase to restore the paused project. Your data is kept. On the free plan it counts towards your two active free projects again.",
  },
  continue_database_setup: {
    mode: "auto",
    title: "Finish the database setup",
    explain: "Re-runs any database setup steps that didn't finish (keys to Vercel, sign-in addresses, starter tables). Steps already done are skipped.",
  },
  recheck_domains: {
    mode: "auto",
    title: "Check the domain again",
    explain: "Asks Vercel for the domain's current state and, when its DNS is on Vercel, adds any missing records. Existing records are never changed or removed.",
  },
  recheck_email: {
    mode: "auto",
    title: "Check email again",
    explain: "Re-checks the sending domain with Resend and finishes any email steps that are now possible. Existing DNS records are never changed or removed.",
  },
  resume_setup: {
    mode: "auto",
    title: "Continue the setup",
    explain: "Picks up the setup where it stopped. Finished steps are not repeated, and anything that costs money still asks first.",
  },
  reconnect: {
    mode: "manual",
    title: "Reconnect the account",
    explain: "The connection to this platform stopped working. Only you can reconnect it, from the Connect accounts page.",
  },
};

const RANK: Record<CheckStatus, number> = { ok: 0, unknown: 1, warn: 2, fail: 3 };

/** Worst status wins; "unknown" never hides a warn/fail, and all-unknown stays unknown. */
export function overallStatus(checks: Pick<HealthCheck, "status">[]): CheckStatus {
  if (!checks.length) return "unknown";
  let worst: CheckStatus = "ok";
  for (const c of checks) if (RANK[c.status] > RANK[worst]) worst = c.status;
  if (worst === "unknown" && checks.some((c) => c.status === "ok")) return "warn";
  return worst;
}

export const STATUS_WORD: Record<CheckStatus, string> = { ok: "Healthy", warn: "Needs a look", fail: "Problem", unknown: "Couldn't check" };
export const STATUS_MARK: Record<CheckStatus, string> = { ok: "✓", warn: "!", fail: "✗", unknown: "?" };

export function describeHealth(r: Pick<HealthReport, "overall" | "checks">): string {
  const head = `Overall: ${STATUS_WORD[r.overall]}`;
  return [head, ...r.checks.map((c) => `${STATUS_MARK[c.status]} ${c.title}: ${c.detail}`)].join("\n");
}

// ── Repair planning ─────────────────────────────────────────────────────────

export type PlannedRepair = {
  kind: RepairKind;
  mode: RepairMode;
  title: string;
  explain: string;
  /** Checks this repair addresses. */
  because: string[];
  facts: Record<string, string | number | boolean | null>;
};

/** One entry per repair kind, merged across checks, in severity order. */
export function planRepairs(checks: HealthCheck[]): PlannedRepair[] {
  const out = new Map<RepairKind, PlannedRepair>();
  const ordered = [...checks].sort((a, b) => RANK[b.status] - RANK[a.status]);
  for (const c of ordered) {
    if (c.status === "ok") continue;
    for (const kind of c.repairs ?? []) {
      const def = REPAIRS[kind];
      const existing = out.get(kind);
      if (existing) {
        existing.because.push(c.title);
        Object.assign(existing.facts, c.facts ?? {});
      } else out.set(kind, { kind, mode: def.mode, title: def.title, explain: def.explain, because: [c.title], facts: { ...(c.facts ?? {}) } });
    }
  }
  return [...out.values()];
}

// ── Production state (rollback awareness) ───────────────────────────────────

export type ProdDeployment = { id: string; state: string; target: string | null; createdAt: string | null; commitMessage: string | null };
export type AliasRequest = { type?: string | null; jobStatus?: string | null; toDeploymentId?: string | null; fromDeploymentId?: string | null; requestedAt?: number | null } | null | undefined;

export type ProductionState = {
  /** The deployment the live website serves, as far as Magic can tell. */
  currentId: string | null;
  /** Vercel has auto-publishing switched off after a rollback. */
  rolledBack: boolean;
  /** A rollback/promote job is still running at Vercel. */
  changing: boolean;
  /** Newest working production deployment. */
  newestReadyId: string | null;
  /** Working production deployments older than the current one, newest first. */
  rollbackTargets: ProdDeployment[];
};

const ts = (d: ProdDeployment) => (d.createdAt ? Date.parse(d.createdAt) || 0 : 0);

/**
 * Work out what production serves. Vercel's documented signal is the project's
 * `lastAliasRequest` (with `rollbackInfo=true`): after a successful rollback the
 * live site stays on `toDeploymentId` until a promote. Without one, the newest
 * ready production deployment is live.
 */
export function productionState(deployments: ProdDeployment[], last: AliasRequest): ProductionState {
  const ready = deployments.filter((d) => d.target === "production" && d.state === "ready").sort((a, b) => ts(b) - ts(a));
  const newestReadyId = ready[0]?.id ?? null;
  const changing = !!last && (last.jobStatus === "pending" || last.jobStatus === "in-progress");
  let currentId = newestReadyId;
  let rolledBack = false;
  if (last && last.jobStatus === "succeeded" && last.toDeploymentId) {
    currentId = last.toDeploymentId;
    rolledBack = last.type === "rollback";
  }
  const current = ready.find((d) => d.id === currentId);
  const rollbackTargets = current ? ready.filter((d) => d.id !== currentId && ts(d) < ts(current)) : ready.slice(1);
  return { currentId, rolledBack, changing, newestReadyId, rollbackTargets };
}

// ── Build log diagnosis ─────────────────────────────────────────────────────

export type BuildClue = { code: string; title: string; hint: string; line: string };

const BUILD_PATTERNS: { code: string; re: RegExp; title: string; hint: string }[] = [
  { code: "module_not_found", re: /Module not found|Cannot find module|Can't resolve '/i, title: "A file or package is missing", hint: "The code imports something that isn't in the repository or package.json. Add the package (npm install <name>) or fix the import path, then push." },
  { code: "type_error", re: /Type error:|error TS\d{3,5}/i, title: "A TypeScript error stopped the build", hint: "Fix the type error shown in the line below, run `npx tsc --noEmit` locally, then push." },
  { code: "missing_env", re: /(environment variable|env var)[^\n]*(missing|not set|undefined|required)|Missing (required )?env/i, title: "A setting (environment variable) is missing", hint: "The build needs a setting that isn't on Vercel. Magic sets the database and email settings itself; add any others in Vercel's project settings." },
  { code: "dependency_conflict", re: /ERESOLVE|peer dep|Conflicting peer dependency/i, title: "Packages don't agree on versions", hint: "Two packages need different versions of the same dependency. Align the versions in package.json (or regenerate the lockfile) and push." },
  { code: "out_of_memory", re: /JavaScript heap out of memory|ENOMEM|Killed\b/i, title: "The build ran out of memory", hint: "The build used more memory than Vercel allows. Look for very large imports or generated files." },
  { code: "lint_error", re: /ESLint.*(error|failed)|Failed to compile\.?\s*$/i, title: "The code checker found an error", hint: "Fix the error shown in the line below and push." },
  { code: "command_failed", re: /Command "[^"]+" exited with \d+|Error: Command failed/i, title: "The build command failed", hint: "Read the lines just above this one in the build log for the real error." },
];

/** First matching clue per pattern, from the bottom of the log up (the last error is usually the real one). */
export function diagnoseBuildLog(lines: string[]): BuildClue[] {
  const out: BuildClue[] = [];
  const seen = new Set<string>();
  for (let i = lines.length - 1; i >= 0 && out.length < 4; i--) {
    const line = lines[i];
    for (const p of BUILD_PATTERNS) {
      if (seen.has(p.code) || !p.re.test(line)) continue;
      seen.add(p.code);
      out.push({ code: p.code, title: p.title, hint: p.hint, line: line.trim().slice(0, 300) });
    }
  }
  return out;
}

// ── Runtime logs ────────────────────────────────────────────────────────────

export type RuntimeLogLine = {
  level: string;
  message: string;
  path: string | null;
  status: number | null;
  source: string | null;
  at: number;
};

export type RuntimeErrorGroup = { message: string; count: number; lastAt: number; paths: string[]; statuses: number[]; level: string };

/**
 * Parse Vercel's runtime-log stream (`application/stream+json`): one JSON
 * object per line. Unparseable lines are skipped, not guessed at.
 */
export function parseRuntimeLogs(text: string, max = 2000): RuntimeLogLine[] {
  const out: RuntimeLogLine[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (out.length >= max) break;
    const s = raw.trim();
    if (!s.startsWith("{")) continue;
    try {
      const o = JSON.parse(s) as Record<string, unknown>;
      if (typeof o.message !== "string" && typeof o.level !== "string") continue;
      out.push({
        level: typeof o.level === "string" ? o.level : "info",
        message: typeof o.message === "string" ? o.message : "",
        path: typeof o.requestPath === "string" ? o.requestPath : null,
        status: typeof o.responseStatusCode === "number" ? o.responseStatusCode : null,
        source: typeof o.source === "string" ? o.source : null,
        at: typeof o.timestampInMs === "number" ? o.timestampInMs : 0,
      });
    } catch {
      /* partial line at the end of a cut-off stream */
    }
  }
  return out;
}

export function isErrorLine(l: RuntimeLogLine): boolean {
  return l.level === "error" || l.level === "fatal" || (l.status !== null && l.status >= 500);
}

/** Normalise volatile bits (ids, numbers, hex) so repeats of one error group together. */
export function errorSignature(message: string): string {
  return message
    .split("\n")[0]
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
    .replace(/\b[0-9a-f]{16,}\b/gi, "<hex>")
    .replace(/\d+/g, "<n>")
    .trim()
    .slice(0, 200);
}

export function groupRuntimeErrors(lines: RuntimeLogLine[], limit = 10): RuntimeErrorGroup[] {
  const groups = new Map<string, RuntimeErrorGroup>();
  for (const l of lines) {
    if (!isErrorLine(l)) continue;
    const msg = l.message || (l.status ? `HTTP ${l.status}` : "Error");
    const key = errorSignature(msg);
    const g = groups.get(key) ?? { message: msg.split("\n")[0].slice(0, 300), count: 0, lastAt: 0, paths: [], statuses: [], level: l.level };
    g.count++;
    if (l.at > g.lastAt) g.lastAt = l.at;
    if (l.path && g.paths.length < 5 && !g.paths.includes(l.path)) g.paths.push(l.path);
    if (l.status && !g.statuses.includes(l.status)) g.statuses.push(l.status);
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || b.lastAt - a.lastAt).slice(0, limit);
}

// ── Problem text → areas ────────────────────────────────────────────────────

const AREA_WORDS: { area: HealthArea; re: RegExp }[] = [
  { area: "email", re: /\b(e-?mails?|inbox|spam|smtp|resend|dkim|spf|dmarc|password reset|confirmation)\b/i },
  { area: "domains", re: /\b(domain|dns|www|ssl|https|certificate|nameservers?|address)\b/i },
  { area: "database", re: /\b(database|supabase|data|table|sign[- ]?up|log[- ]?in|sign[- ]?in|auth|users?)\b/i },
  { area: "hosting", re: /\b(deploy\w*|build|vercel|publish\w*|push\w*|changes? (don'?t|not) show)\b/i },
  { area: "website", re: /\b(down|offline|blank|500|404|error page|slow|crash\w*|broken|not loading|won'?t load)\b/i },
  { area: "repository", re: /\b(github|repo(sitory)?|commit|code)\b/i },
];

/** Which areas a person's description of the problem points at (possibly none). */
export function areasForProblem(text: string | null | undefined): HealthArea[] {
  if (!text) return [];
  const out: HealthArea[] = [];
  for (const { area, re } of AREA_WORDS) if (re.test(text) && !out.includes(area)) out.push(area);
  return out;
}

/** Keep the checks relevant to the problem first; everything not ok stays in. */
export function focusChecks(checks: HealthCheck[], areas: HealthArea[]): HealthCheck[] {
  if (!areas.length) return checks.filter((c) => c.status !== "ok");
  const rel = (c: HealthCheck) => areas.includes(c.area) || (areas.includes("website") && c.area === "hosting");
  return [...checks.filter((c) => rel(c)), ...checks.filter((c) => !rel(c) && c.status !== "ok")];
}
