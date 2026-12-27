// Tests for app/ink.js: node --test tests/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { liftInk } from "../app/ink.js";

const W = 480, H = 240;
/** A photo of paper: `light(x, y)` is the brightness 0–1, strokes are drawn with `ink`, ruled lines every 40 dots. */
function photo({ light, ink = [25, 40, 130], paper = [250, 246, 235], ruled = false }) {
  const data = new Uint8ClampedArray(W * H * 4);
  let seed = 7;
  const noise = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5) * 8;
  const isInk = (x, y) => x > 60 && x < 420 && Math.abs(y - (120 + 60 * Math.sin(x / 30))) < 4;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = (y * W + x) * 4, base = isInk(x, y) ? ink : ruled && y % 40 === 0 ? paper.map((v) => v * 0.86) : paper, l = light(x, y);
    for (let c = 0; c < 3; c++) data[p + c] = base[c] * l + noise();
    data[p + 3] = 255;
  }
  return { img: { data, width: W, height: H }, isInk };
}
/** Share of the ink that is kept solid and share of the paper that is left visible. */
function score({ img, isInk }) {
  liftInk(img);
  let ink = 0, solid = 0, paper = 0, dirt = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const a = img.data[(y * W + x) * 4 + 3];
    if (isInk(x, y)) { ink++; if (a > 200) solid++; } else { paper++; if (a > 20) dirt++; }
  }
  return { solid: solid / ink, dirt: dirt / paper };
}

test("paper goes and ink stays: bright light, shade, and a shadow across the sheet", () => {
  for (const light of [() => 1, () => 0.55, (x) => 1 - 0.6 * (x / W)]) {
    const s = score(photo({ light }));
    assert.ok(s.solid > 0.98 && s.dirt < 0.001, JSON.stringify(s));
  }
});

test("a red stamp and a pencil are kept too", () => {
  for (const ink of [[205, 40, 50], [130, 130, 130]]) {
    const s = score(photo({ light: () => 0.7, ink }));
    assert.ok(s.solid > 0.98 && s.dirt < 0.001, JSON.stringify(s));
  }
});

test("the ruled lines of a notebook go", () => {
  const s = score(photo({ light: () => 0.8, ruled: true }));
  assert.ok(s.solid > 0.98 && s.dirt < 0.001, JSON.stringify(s));
});

test("an empty sheet leaves nothing", () => {
  const { img } = photo({ light: (x) => 1 - 0.4 * (x / W), ink: [250, 246, 235] });
  assert.equal(liftInk(img), 0);
});

test("a picture that is already transparent is left alone", () => {
  const { img, isInk } = photo({ light: () => 1 });
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (!isInk(x, y)) img.data.fill(0, (y * W + x) * 4, (y * W + x) * 4 + 4);
  const before = img.data.slice();
  assert.ok(liftInk(img) > 0);
  assert.deepEqual(img.data, before);
});
