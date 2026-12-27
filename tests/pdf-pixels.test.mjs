// Tests for app/pdf-pixels.js: node --test tests/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { inflate, unpredict, toRgba } from "../app/pdf-pixels.js";

const W = 7, H = 11, CH = 3, ROW = W * CH;
const image = Uint8Array.from({ length: ROW * H }, (_, i) => (i * i * 31 + i * 17) & 255);

/** PNG filters, written straight from the specification: row y uses filter `type(y)`. */
function filter(type) {
  const out = [];
  const at = (x, y) => (x < 0 || y < 0 ? 0 : image[y * ROW + x]);
  for (let y = 0; y < H; y++) {
    const f = type(y);
    out.push(f);
    for (let x = 0; x < ROW; x++) {
      const a = at(x - CH, y), b = at(x, y - 1), c = x < CH ? 0 : at(x - CH, y - 1);
      const e = a + b - c, near = [a, b, c].reduce((m, v) => (Math.abs(e - v) < Math.abs(e - m) ? v : m));
      out.push((at(x, y) - [0, a, b, Math.floor((a + b) / 2), near][f]) & 255);
    }
  }
  return Uint8Array.from(out);
}

test("every PNG row filter gives the picture back", () => {
  for (let f = 0; f < 5; f++) assert.deepEqual(unpredict(filter(() => f), 15, CH, W), image, `filter ${f}`);
  assert.deepEqual(unpredict(filter((y) => y % 5), 12, CH, W), image);
});

test("TIFF predictor and no predictor", () => {
  const tiff = image.map((v, i) => (i % ROW < CH ? v : v - image[i - CH]));
  assert.deepEqual(unpredict(tiff, 2, CH, W), image);
  assert.equal(unpredict(image, 1, CH, W), image);
});

test("inflate, then RGBA for grey and colour; a short picture is refused", async () => {
  assert.deepEqual(await inflate(deflateSync(image)), image);
  assert.deepEqual([...toRgba(Uint8Array.of(9, 200), 1, 2, 1)], [9, 9, 9, 255, 200, 200, 200, 255]);
  assert.deepEqual([...toRgba(Uint8Array.of(1, 2, 3), 3, 1, 1)], [1, 2, 3, 255]);
  assert.equal(toRgba(Uint8Array.of(1, 2), 3, 1, 1), null);
});
