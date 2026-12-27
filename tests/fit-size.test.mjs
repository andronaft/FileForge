// Tests for app/fit-size.js: node --test tests/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { fitPicture } from "../app/fit-size.js";

/** A stand-in for the browser's encoder: bytes grow with the pixels and with the quality, like a detailed photo. */
const camera = (calls = { n: 0 }) => async (w, h, q) => { calls.n++; return { size: 600 + (w * h) ** 0.9 * (0.05 + q / 90) }; };
const fit = (width, height, kb, quality = 90, calls) => fitPicture({ width, height, limit: kb * 1024, quality, encode: camera(calls) });

test("a large photo loses pixels before it loses quality", async () => {
  const got = await fit(4000, 3000, 300);
  assert.ok(got.blob.size <= 300 * 1024 && got.blob.size > 270 * 1024, `${got.blob.size}`);
  assert.ok(got.quality >= 45);
  assert.ok(got.width < 4000 && got.width >= 1200);
  assert.ok(Math.abs(got.width / got.height - 4 / 3) < 0.01);
});

test("a photo that fits at a decent quality keeps every pixel", async () => {
  const got = await fit(1000, 800, 120);
  assert.deepEqual([got.width, got.height], [1000, 800]);
  assert.ok(got.quality >= 45 && got.quality <= 90);
});

test("a small photo gives up quality before pixels", async () => {
  const got = await fit(413, 531, 20);
  assert.deepEqual([got.width, got.height], [413, 531]);
  assert.ok(got.quality >= 20 && got.quality < 45, `${got.quality}`);
});

test("very small limits still work, and impossible ones say so", async () => {
  const got = await fit(4000, 3000, 6);
  assert.ok(got.blob.size <= 6 * 1024 && got.width < 1200 && got.quality >= 20);
  assert.equal(await fit(4000, 3000, 0.5), null);
});

test("the quality chosen by the person is never exceeded, even a low one", async () => {
  for (const q of [10, 30, 60]) assert.ok((await fit(4000, 3000, 100, q)).quality <= q);
});

test("it does not take many tries", async () => {
  for (const kb of [20, 100, 1000]) { const calls = { n: 0 }; await fit(6000, 4000, kb, 90, calls); assert.ok(calls.n <= 40, `${kb} KB took ${calls.n}`); }
});
