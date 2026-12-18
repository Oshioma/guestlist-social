import express, { type Request, type Response, type NextFunction } from "express";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { APP_VERSION, DIRS, HOST, PORT, ensureFolderStructure } from "./config.js";
import {
  archivesForAccount,
  getAccount,
  getSettings,
  listAccounts,
  listEvents,
  logEvent,
  now,
  openDb,
  saveSettings,
  updateAccount,
} from "./db.js";
import { commitImport, previewCsv } from "./csv.js";
import { cancelJob, enqueue, listJobs, pauseQueue, recoverQueue, resumeQueue, retryJob } from "./jobs.js";
import { assignUnmatched, listUnmatched, scanOnce, startWatcher } from "./watcher.js";
import { computeSummary } from "./stats.js";
import { generateReport, listReports } from "./report.js";
import { browserState, closeBrowser, launchBrowser, showWhm } from "./browser/session.js";
import {
  REQUIRED_STATEMENT,
  STEPS,
  automationState,
  confirmPermission,
  requestStop,
  revokePermission,
  startAutomation,
  suggestTestAccount,
} from "./browser/automation.js";
import type { ImportPreview, Settings } from "../shared/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

type Handler = (req: Request, res: Response) => unknown | Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) =>
  Promise.resolve()
    .then(() => fn(req, res))
    .catch((e: Error) => {
    if (res.headersSent) return next(e);
    res.status(400).json({ error: e.message });
  });

export function createApp(port = PORT) {
  const app = express();
  app.disable("x-powered-by");

  // Localhost-only hardening:
  // 1) reject requests whose Host header is not this machine (blocks DNS-rebinding attacks);
  // 2) state-changing requests must carry a custom header that other websites cannot send.
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  app.use((req, res, next) => {
    if (!allowedHosts.has(String(req.headers.host))) return res.status(403).send("Oshioma Archives only answers on localhost.");
    if (req.method !== "GET" && req.method !== "HEAD" && req.headers["x-oshioma"] !== "1") {
      return res.status(403).json({ error: "Missing app header." });
    }
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
    );
    next();
  });
  app.use(express.json({ limit: "25mb" }));

  // ---------- overview ----------
  app.get("/api/summary", wrap((_req, res) => res.json(computeSummary())));
  app.get("/api/events", wrap((req, res) => res.json(listEvents(undefined, Number(req.query.limit) || 100))));

  // ---------- accounts ----------
  app.get("/api/accounts", wrap((_req, res) => res.json(listAccounts())));
  app.get(
    "/api/accounts/:id",
    wrap((req, res) => {
      const id = Number(req.params.id);
      const account = getAccount(id);
      if (!account) return res.status(404).json({ error: "Not found" });
      res.json({ account, archives: archivesForAccount(id), events: listEvents(id, 100) });
    }),
  );

  app.post(
    "/api/accounts/:id/action",
    wrap((req, res) => {
      const id = Number(req.params.id);
      const account = getAccount(id);
      if (!account) return res.status(404).json({ error: "Not found" });
      const action = String(req.body?.action ?? "");
      const latest = archivesForAccount(id)[0];
      switch (action) {
        case "reverify":
          if (!latest) throw new Error("No archive to verify yet.");
          enqueue("verify", id, latest.id);
          break;
        case "extract": {
          const good = archivesForAccount(id).find((a) => a.status === "verified" || a.status === "warning");
          if (!good) throw new Error("Only verified archives can be extracted.");
          enqueue("extract", id, good.id);
          break;
        }
        case "start_manual":
          updateAccount(id, { backupStatus: "in_progress", startedAt: account.startedAt ?? now() });
          logEvent(id, "info", "Manual backup started (Mode A).");
          break;
        case "mark_manual_done":
          updateAccount(id, { backupStatus: "generated", manualDone: true });
          logEvent(id, "info", "Marked as generated and downloaded manually; waiting for the file to appear in the watch folder.");
          break;
        case "clear_needs_check":
          if (req.body?.confirm !== true) throw new Error("Confirm that you have checked cPanel and no backup is running.");
          updateAccount(id, { backupStatus: "pending", generationStartedAt: null, lastError: null });
          logEvent(id, "warn", "You confirmed no backup is running in cPanel; the account can be processed again.");
          break;
        case "reset_failed":
          updateAccount(id, {
            backupStatus: account.backupStatus === "failed" ? "pending" : account.backupStatus,
            downloadStatus: account.downloadStatus === "failed" ? "pending" : account.downloadStatus,
            lastError: null,
          });
          logEvent(id, "info", "Failure cleared for retry. Existing archives were kept.");
          break;
        case "skip":
          updateAccount(id, { backupStatus: "skipped" });
          break;
        case "unskip":
          updateAccount(id, { backupStatus: "pending" });
          break;
        case "reveal": {
          const target = latest ? path.join(DIRS.root, latest.relPath) : DIRS.originals;
          if (process.platform === "darwin") spawn("open", ["-R", target], { stdio: "ignore", detached: true }).unref();
          break;
        }
        default:
          throw new Error(`Unknown action '${action}'`);
      }
      res.json({ ok: true, account: getAccount(id) });
    }),
  );

  // ---------- import ----------
  app.post("/api/import/preview", wrap((req, res) => res.json(previewCsv(String(req.body?.csv ?? "")))));
  app.post(
    "/api/import/commit",
    wrap((req, res) => {
      const preview = previewCsv(String(req.body?.csv ?? "")) as ImportPreview;
      if (preview.errors.length) throw new Error(preview.errors.join(" "));
      res.json(commitImport(preview));
    }),
  );

  // ---------- jobs & downloads ----------
  app.get("/api/jobs", wrap((_req, res) => res.json(listJobs(100))));
  app.post("/api/jobs/pause", wrap((_req, res) => (pauseQueue(), res.json({ ok: true }))));
  app.post("/api/jobs/resume", wrap((_req, res) => (resumeQueue(), res.json({ ok: true }))));
  app.post("/api/jobs/:id/retry", wrap((req, res) => (retryJob(Number(req.params.id)), res.json({ ok: true }))));
  app.post("/api/jobs/:id/cancel", wrap((req, res) => (cancelJob(Number(req.params.id)), res.json({ ok: true }))));
  app.get("/api/downloads/unmatched", wrap((_req, res) => res.json(listUnmatched())));
  app.post("/api/downloads/scan", wrap((_req, res) => res.json(scanOnce(0))));
  app.post(
    "/api/downloads/assign",
    wrap((req, res) => {
      assignUnmatched(String(req.body?.path ?? ""), Number(req.body?.accountId));
      res.json({ ok: true });
    }),
  );

  // ---------- settings ----------
  app.get("/api/settings", wrap((_req, res) => res.json({ ...getSettings(), archiveRoot: DIRS.root, version: APP_VERSION })));
  app.put(
    "/api/settings",
    wrap((req, res) => {
      const b = req.body as Partial<Settings>;
      const patch: Partial<Settings> = {};
      if (typeof b.whmUrl === "string") {
        const u = b.whmUrl.trim();
        if (u) {
          const parsed = new URL(u);
          if (parsed.protocol !== "https:") throw new Error("The WHM address must start with https://");
          if (parsed.username || parsed.password) throw new Error("Do not put a username or password in the address.");
          patch.whmUrl = parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname);
        } else patch.whmUrl = "";
      }
      if (typeof b.watchFolder === "string" && b.watchFolder.trim()) {
        const f = path.resolve(b.watchFolder.trim().replace(/^~(?=$|\/)/, process.env.HOME ?? "~"));
        if (!fs.existsSync(f) || !fs.statSync(f).isDirectory()) throw new Error(`Folder not found: ${f}`);
        patch.watchFolder = f;
      }
      if (b.copyMode === "copy" || b.copyMode === "move") patch.copyMode = b.copyMode;
      if (Number(b.maxUncompressedGiB) > 0) patch.maxUncompressedGiB = Number(b.maxUncompressedGiB);
      if (Number(b.maxEntries) > 0) patch.maxEntries = Number(b.maxEntries);
      if (Number(b.backupTimeoutMinutes) > 0) patch.backupTimeoutMinutes = Number(b.backupTimeoutMinutes);
      res.json(saveSettings(patch));
    }),
  );

  // ---------- browser & automation ----------
  app.get("/api/browser", wrap((_req, res) => res.json(browserState())));
  app.post("/api/browser/launch", wrap(async (_req, res) => res.json(await launchBrowser())));
  app.post("/api/browser/show-whm", wrap(async (_req, res) => (await showWhm(), res.json(browserState()))));
  app.post("/api/browser/close", wrap(async (_req, res) => (await closeBrowser(), res.json(browserState()))));

  app.get(
    "/api/automation",
    wrap((_req, res) =>
      res.json({ ...automationState(), steps: STEPS, requiredStatement: REQUIRED_STATEMENT, suggestedTest: suggestTestAccount(listAccounts()) }),
    ),
  );
  app.post(
    "/api/automation/permission",
    wrap((req, res) => {
      confirmPermission(String(req.body?.statement ?? ""), req.body?.reference ? String(req.body.reference) : null);
      res.json(automationState());
    }),
  );
  app.post("/api/automation/revoke", wrap((_req, res) => (revokePermission(), res.json(automationState()))));
  app.post(
    "/api/automation/start",
    wrap((req, res) => {
      const ids = Array.isArray(req.body?.accountIds) ? (req.body.accountIds as unknown[]).map(Number) : [];
      startAutomation(ids, { downloadOnly: req.body?.downloadOnly === true });
      res.json(automationState());
    }),
  );
  app.post("/api/automation/stop", wrap((_req, res) => (requestStop(), res.json(automationState()))));

  // ---------- reports ----------
  app.get("/api/reports", wrap((_req, res) => res.json(listReports())));
  app.post("/api/reports", wrap((_req, res) => res.json(generateReport())));
  app.get(
    "/api/reports/:name",
    wrap((req, res) => {
      const name = path.basename(String(req.params.name));
      if (!/^completion-report-[\w-]+\.(html|csv|json)$/.test(name)) return res.status(404).end();
      const file = path.join(DIRS.reports, name);
      if (!fs.existsSync(file)) return res.status(404).end();
      if (req.query.download === "1") res.download(file, name);
      else res.sendFile(file);
    }),
  );

  // ---------- UI ----------
  const web = path.resolve(__dirname, "../web");
  if (fs.existsSync(web)) {
    app.use(express.static(web, { index: "index.html" }));
    app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(web, "index.html")));
  }
  return app;
}

export function boot(opts: { watcher?: boolean } = {}) {
  ensureFolderStructure();
  openDb();
  recoverQueue();
  if (opts.watcher !== false) startWatcher();
}

/** Open the dashboard in Safari (falls back to the default browser if Safari can't be used). */
function openInSafari(url: string) {
  const p = spawn("open", ["-a", "Safari", url], { stdio: "ignore", detached: true });
  p.on("exit", (code) => {
    if (code !== 0) spawn("open", [url], { stdio: "ignore", detached: true }).unref();
  });
  p.unref();
}

async function main() {
  boot();
  const app = createApp();
  const server = app.listen(PORT, HOST, () => {
    const url = `http://localhost:${PORT}`;
    console.log(`\n  Oshioma Archives ${APP_VERSION}`);
    console.log(`  Running at ${url}  (localhost only)`);
    console.log(`  Archive folder: ${DIRS.root}\n  Press Ctrl+C to quit.\n`);
    if (process.argv.includes("--open") && process.platform === "darwin") {
      openInSafari(url);
    }
  });
  server.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code === "EADDRINUSE") {
      console.log(`Oshioma Archives already seems to be running at http://localhost:${PORT}`);
      if (process.argv.includes("--open") && process.platform === "darwin") openInSafari(`http://localhost:${PORT}`);
      process.exit(0);
    }
    throw e;
  });
  const shutdown = async () => {
    console.log("\nShutting down… (any unfinished work resumes next time)");
    await closeBrowser();
    server.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}
