import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSize, parseWhmDate, quotaState, formatBytes } from "../src/shared/units.js";

test("parseSize understands WHM sizes", () => {
  assert.equal(parseSize("123M"), 123 * 1024 ** 2);
  assert.equal(parseSize("1.5 GB"), Math.round(1.5 * 1024 ** 3));
  assert.equal(parseSize("2,048 MB"), 2048 * 1024 ** 2);
  assert.equal(parseSize("500"), 500 * 1024 ** 2, "bare numbers are MB");
  assert.equal(parseSize("unlimited"), null);
  assert.equal(parseSize(""), null);
  assert.equal(parseSize("lots"), null);
});

test("parseWhmDate handles the formats WHM exports", () => {
  assert.equal(parseWhmDate("Jan 14 2006"), "2006-01-14");
  assert.equal(parseWhmDate("06 Jul 21 14:02"), "2006-07-21");
  assert.equal(parseWhmDate("2012-03-04"), "2012-03-04");
  assert.equal(parseWhmDate("1300000000"), "2011-03-13");
  assert.equal(parseWhmDate("14 Jan 2006"), "2006-01-14");
  assert.equal(parseWhmDate("3/2/2003"), "2003-03-02");
  assert.equal(parseWhmDate("nonsense"), null);
});

test("quota states", () => {
  assert.equal(quotaState(95, 100), "near");
  assert.equal(quotaState(120, 100), "over");
  assert.equal(quotaState(10, 100), "ok");
  assert.equal(quotaState(10, null), "unlimited");
  assert.equal(quotaState(null, 100), "unknown");
  assert.equal(formatBytes(1536), "1.5 KB");
});
