// Tests for app/nup-layout.js: node --test tests/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { nupLayout } from "../app/nup-layout.js";

const A4 = [595.28, 841.89], SLIDE = [960, 540], MM = 72 / 25.4;
const edges = { margin: 10 * MM, gap: 5 * MM };
const shape = (r) => `${r.cols}x${r.rows} ${r.sheet[0] > r.sheet[1] ? "landscape" : "portrait"}`;

test("two upright pages stand side by side on a landscape sheet", () => {
  assert.equal(shape(nupLayout(2, A4, A4, edges)), "2x1 landscape");
});

test("two slides go one above the other, twice as large as four on a sheet", () => {
  const two = nupLayout(2, SLIDE, A4, edges), four = nupLayout(4, SLIDE, A4, edges);
  assert.equal(shape(two), "1x2 portrait");
  assert.ok(two.scale > four.scale * 1.3, `${two.scale} against ${four.scale}`);
});

test("one page per sheet follows the page", () => {
  assert.equal(shape(nupLayout(1, SLIDE, A4, edges)), "1x1 landscape");
  assert.equal(shape(nupLayout(1, A4, A4, edges)), "1x1 portrait");
});

test("a chosen orientation is kept, and the grid still fits it best", () => {
  // on a turned sheet slides are still larger one above the other: 385/960 = 0.40 of the size side by side, 262/540 = 0.49 stacked
  assert.equal(shape(nupLayout(2, SLIDE, A4, { ...edges, orient: "landscape" })), "1x2 landscape");
  assert.equal(shape(nupLayout(2, A4, A4, { ...edges, orient: "portrait" })), "1x2 portrait");
  assert.equal(shape(nupLayout(6, A4, A4, { ...edges, orient: "portrait" })), "2x3 portrait");
});

test("every page fits its cell and the cells fit the sheet", () => {
  for (const n of [1, 2, 4, 6, 9, 16]) for (const page of [A4, SLIDE, [500, 500]]) {
    const r = nupLayout(n, page, A4, edges);
    assert.equal(r.cols * r.rows, n);
    assert.ok(page[0] * r.scale <= r.cell[0] + 1e-6 && page[1] * r.scale <= r.cell[1] + 1e-6);
    assert.ok(r.cols * r.cell[0] + (r.cols - 1) * edges.gap + 2 * edges.margin <= r.sheet[0] + 1e-6);
  }
});
