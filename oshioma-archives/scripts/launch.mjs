#!/usr/bin/env node
// Launches Oshioma Archives: installs dependencies and builds on first run (or after an update),
// then starts the localhost server and opens it in your browser.
import { spawnSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);
const demo = process.argv.includes("--demo");

const [maj, min] = process.versions.node.split(".").map(Number);
if (maj < 22 || (maj === 22 && min < 13)) {
  console.error(`Oshioma Archives needs Node.js 22.13 or newer (you have ${process.versions.node}).`);
  console.error("Install the current LTS from https://nodejs.org or with:  brew install node");
  process.exit(1);
}

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const run = (args, label) => {
  console.log(`→ ${label}…`);
  const r = spawnSync(npm, args, { stdio: "inherit", env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1" } });
  if (r.status !== 0) {
    console.error(`✘ ${label} failed.`);
    process.exit(r.status ?? 1);
  }
};

if (!fs.existsSync(path.join(root, "node_modules"))) run(["install", "--no-audit", "--no-fund"], "Installing dependencies (first run only)");

// Rebuild when any source file is newer than the last build.
const marker = path.join(root, "dist", ".built");
const newest = (dir) => {
  let t = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    t = Math.max(t, e.isDirectory() ? newest(p) : fs.statSync(p).mtimeMs);
  }
  return t;
};
const builtAt = fs.existsSync(marker) ? fs.statSync(marker).mtimeMs : 0;
if (newest(path.join(root, "src")) > builtAt || !fs.existsSync(path.join(root, "dist", "web", "index.html"))) {
  run(["run", "build", "--silent"], "Building the app");
  fs.writeFileSync(marker, new Date().toISOString());
}

// Chromium for the visible browser (needed for the Backup assistant). Optional: skip quietly if offline.
try {
  const require = createRequire(import.meta.url);
  const { chromium } = require("playwright");
  if (!process.env.OA_CHROMIUM_PATH && !fs.existsSync(chromium.executablePath())) {
    console.log("→ Downloading Chromium for the Backup assistant (one time, ~150 MB)…");
    spawnSync(process.platform === "win32" ? "npx.cmd" : "npx", ["playwright", "install", "chromium"], { stdio: "inherit" });
  }
} catch {
  /* the dashboard still works without it */
}

const env = { ...process.env };
if (demo) {
  env.OA_ROOT = path.join(root, "demo-data", "Oshioma Archives");
  env.OA_WATCH = path.join(root, "demo-data", "Downloads");
  env.OA_PORT = env.OA_PORT || "4378";
  console.log("→ DEMO MODE: using simulated accounts in ./demo-data (your real archive is untouched).");
}

const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "dist/server/index.js", "--open"], { stdio: "inherit", env });
const forward = (sig) => child.kill(sig);
process.on("SIGINT", forward);
process.on("SIGTERM", forward);
child.on("exit", (code) => process.exit(code ?? 0));
