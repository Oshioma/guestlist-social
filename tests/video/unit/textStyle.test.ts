import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  TYPE_FONTS,
  TYPE_FONT_INFO,
  baseStyle,
  cleanStyle,
  diffStyle,
  hexColour,
  nearestWeight,
  resolveStyle,
} from "../../../lib/video/textStyle";

test("cleanStyle keeps valid values and clamps ranges", () => {
  assert.deepEqual(
    cleanStyle({
      font: "montserrat",
      weight: "900",
      size: 9,
      letter_spacing: -1,
      line_height: 1.5,
      colour: "fc0",
      background: "glow",
      position: "middle",
      case: "upper",
      junk: 1,
    }),
    { font: "montserrat", weight: 900, size: 1.8, letter_spacing: -0.05, line_height: 1.5, colour: "#FFCC00", position: "middle", case: "upper" }
  );
  assert.deepEqual(cleanStyle(null), {});
  assert.deepEqual(cleanStyle([1]), {});
  assert.deepEqual(cleanStyle({ font: "comic", colour: "red", size: "" }), {});
});

test("weights snap to what the font has", () => {
  assert.equal(nearestWeight("anton", 900), 400);
  assert.equal(nearestWeight("classic", 500), 400);
  assert.equal(nearestWeight("classic", 600), 700);
  assert.equal(nearestWeight("oswald", 900), 700);
  assert.equal(resolveStyle(baseStyle(), { font: "bebas" }).weight, 400);
});

test("layers: look and brand, then reel, then shot", () => {
  const base = baseStyle("clean", { font: "poppins", primary: "#FFEE00" });
  assert.equal(base.background, "shadow");
  assert.equal(base.font, "poppins");
  assert.equal(base.box_colour, "#000000"); // brand colour only colours a box

  const boxed = baseStyle("bold_box", { font: "nope", primary: "#ffee00" });
  assert.equal(boxed.font, "classic");
  assert.equal(boxed.box_colour, "#FFEE00");
  assert.equal(boxed.colour, "#000000");

  const full = resolveStyle(boxed, { size: 1.2, font: "inter" }, { size: 0.8, case: "upper" });
  assert.equal(full.size, 0.8);
  assert.equal(full.font, "inter");
  assert.equal(full.case, "upper");
  assert.deepEqual(diffStyle(full, boxed), { font: "inter", size: 0.8, case: "upper" });
});

test("hexColour", () => {
  assert.equal(hexColour("#abc"), "#AABBCC");
  assert.equal(hexColour("12ab9F"), "#12AB9F");
  assert.equal(hexColour("#12345"), undefined);
});

test("the font list matches the worker's", () => {
  const py = readFileSync(new URL("../../../worker/video/gl_video/textstyle.py", import.meta.url), "utf8");
  const block = py.slice(py.indexOf("FONTS: dict"), py.indexOf("WEIGHTS ="));
  const worker = [...block.matchAll(/"(\w+)": \("[^"]+", \(([\d, ]+)\)\)/g)].map((m) => ({
    key: m[1],
    weights: m[2].split(",").map((x) => x.trim()).filter(Boolean).map(Number),
  }));
  assert.deepEqual(worker.map((w) => w.key), [...TYPE_FONTS]);
  for (const w of worker) assert.deepEqual(TYPE_FONT_INFO[w.key as keyof typeof TYPE_FONT_INFO].weights, w.weights, w.key);
});
