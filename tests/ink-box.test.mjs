import test from "node:test";
import assert from "node:assert/strict";
import { inkBoxOf } from "../app/ink-box.js";

const page = (w, h, paper, rects = []) => {
  const d = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let i = 0; i < w * h; i++) d.fill(paper, i * 4, i * 4 + 3);
  for (const [x, y, rw, rh, v] of rects) for (let b = y; b < y + rh; b++) for (let a = x; a < x + rw; a++) d.fill(v, (b * w + a) * 4, (b * w + a) * 4 + 3);
  return inkBoxOf(d, w, h);
};

test("a blank page has no box, on white and on grey paper", () => {
  assert.equal(page(100, 140, 255), null);
  assert.equal(page(100, 140, 242), null);
});

test("a pale card on white paper is content", () => {
  assert.deepEqual(page(100, 140, 255, [[20, 30, 60, 40, 238], [25, 35, 10, 5, 0]]), { x0: 20, y0: 30, x1: 80, y1: 70 });
});

test("pale dust on white paper is not", () => {
  assert.deepEqual(page(100, 140, 255, [[20, 30, 10, 10, 0], [90, 130, 2, 2, 240]]), { x0: 20, y0: 30, x1: 30, y1: 40 });
});

test("grey paper of a scan is cut, one dark dot counts", () => {
  assert.deepEqual(page(100, 140, 241, [[20, 30, 10, 10, 0], [60, 90, 1, 1, 90]]), { x0: 20, y0: 30, x1: 61, y1: 91 });
});
