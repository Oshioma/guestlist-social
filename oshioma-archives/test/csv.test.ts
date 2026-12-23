import { test } from "node:test";
import assert from "node:assert/strict";
import { tempEnv, DEMO_CSV } from "./helpers.js";

const env = tempEnv("csv");
const { ensureFolderStructure } = await import("../src/server/config.js");
const { openDb, listAccounts, updateAccount, getAccountByUsername } = await import("../src/server/db.js");
const { previewCsv, commitImport } = await import("../src/server/csv.js");
ensureFolderStructure();
openDb();

test("maps WHM headers and parses rows", () => {
  const p = previewCsv(DEMO_CSV);
  assert.deepEqual(p.errors, []);
  assert.equal(p.rows.length, 4);
  assert.equal(p.mapping.username, "User Name");
  assert.equal(p.mapping.diskUsed, "Disk Used");
  const gamma = p.rows.find((r) => r.username === "gamma")!;
  assert.equal(gamma.suspended, true);
  assert.equal(gamma.diskUsedBytes, Math.round(1.2 * 1024 ** 3));
  const delta = p.rows.find((r) => r.username === "delta")!;
  assert.equal(delta.diskQuotaBytes, null);
  assert.equal(delta.createdAt, "2011-03-13");
});

test("rejects CSVs without required columns", () => {
  const p = previewCsv("foo,bar\n1,2\n");
  assert.ok(p.errors.some((e) => e.includes("username")));
});

test("skips invalid usernames and duplicates with warnings", () => {
  const p = previewCsv("Domain,User\na.com,good\nb.com,bad user!\nc.com,good\n");
  assert.equal(p.rows.length, 1);
  assert.equal(p.warnings.length, 2);
});

test("re-import updates details but never resets progress", () => {
  commitImport(previewCsv(DEMO_CSV));
  assert.equal(listAccounts().length, 4);
  const alpha = getAccountByUsername("alpha")!;
  updateAccount(alpha.id, { downloadStatus: "downloaded", verifyStatus: "verified" });
  const r = commitImport(previewCsv(DEMO_CSV.replace("120M", "130M")));
  assert.deepEqual(r, { inserted: 0, updated: 4 });
  const after = getAccountByUsername("alpha")!;
  assert.equal(after.verifyStatus, "verified");
  assert.equal(after.diskUsedBytes, 130 * 1024 ** 2);
  assert.equal(getAccountByUsername("beta")!.quotaState, "near");
  assert.equal(getAccountByUsername("gamma")!.quotaState, "over");
});

test.after(() => env.cleanup());
