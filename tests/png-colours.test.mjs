// Tests for app/png-colours.js: node --test tests/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import { exactColours, chooseColours, mapColours, stepsShown, smallPng } from "../app/png-colours.js";

/** A small reader for palette PNGs, written from the specification. */
async function read(blob) {
  const b = Buffer.from(await blob.arrayBuffer());
  assert.equal(b.toString("latin1", 1, 4), "PNG");
  const parts = {};
  for (let i = 8; i < b.length;) { const n = b.readUInt32BE(i), name = b.toString("latin1", i + 4, i + 8); parts[name] = b.subarray(i + 8, i + 8 + n); i += 12 + n; }
  const w = parts.IHDR.readUInt32BE(0), h = parts.IHDR.readUInt32BE(4), bits = parts.IHDR[8];
  assert.equal(parts.IHDR[9], 3);
  const raw = inflateSync(parts.IDAT), row = Math.ceil((w * bits) / 8), px = [];
  assert.equal(raw.length, (row + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const c = (raw[y * (row + 1) + 1 + ((x * bits) >> 3)] >> (8 - bits - ((x * bits) & 7))) & ((1 << bits) - 1);
    px.push(...parts.PLTE.subarray(3 * c, 3 * c + 3), parts.tRNS?.[c] ?? 255);
  }
  return { w, h, bits, px };
}

test("few colours: the picture comes back exactly, with 1, 2, 4 or 8 bits per dot", async () => {
  for (const [count, bits] of [[2, 1], [3, 2], [4, 2], [9, 4], [16, 4], [17, 8], [256, 8]]) {
    const w = 37, h = 19, px = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) { const c = (i * 7) % count; px.set([c, 255 - c, (c * 5) & 255, c % 3 ? 255 : 100 + (c % 50)], 4 * i); }
    const { blob, exact, colours } = await smallPng(px, w, h), got = await read(blob);
    assert.ok(exact);
    assert.equal(colours, count);
    assert.equal(got.bits, bits);
    assert.deepEqual([got.w, got.h], [w, h]);
    assert.deepEqual(got.px, [...px]);
  }
});

test("a smooth picture stays close, on average and in every area", async () => {
  const w = 160, h = 120, px = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px.set([x * 1.6, y * 2.1, 255 - x, 255], 4 * (y * w + x));
  assert.equal(exactColours(px), null);
  const { blob, colours } = await smallPng(px, w, h), got = await read(blob);
  assert.ok(colours <= 256 && colours > 200);
  let sum = 0;
  for (let i = 0; i < px.length; i++) sum += (px[i] - got.px[i]) ** 2;
  assert.ok(10 * Math.log10(65025 / (sum / px.length)) > 33, "at least 33 dB");
  for (let y = 0; y < h; y += 20) for (let x = 0; x < w; x += 20) for (let c = 0; c < 3; c++) {
    let a = 0, b = 0;
    for (let v = 0; v < 20; v++) for (let u = 0; u < 20; u++) { const i = 4 * ((y + v) * w + x + u) + c; a += px[i]; b += got.px[i]; }
    assert.ok(Math.abs(a - b) / 400 < 5, `area ${x},${y}: ${a / 400} against ${b / 400}`);
  }
});

test("see-through stays see-through and solid stays solid", async () => {
  const w = 64, h = 64, px = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) px.set([(i * 13) & 255, (i * 29) & 255, (i * 53) & 255, i % 3 === 0 ? 0 : i % 3 === 1 ? 255 : (i >> 4) & 255 || 1], 4 * i);
  const got = await read((await smallPng(px, w, h)).blob);
  for (let i = 3; i < px.length; i += 4) if (px[i] === 0 || px[i] === 255) assert.equal(got.px[i], px[i]);
});

test("fewer colours when asked", () => {
  const px = Uint8Array.from({ length: 4 * 5000 }, (_, i) => (i % 4 === 3 ? 255 : (i * 37 + (i >> 5)) & 255));
  for (const max of [2, 16, 64]) assert.ok(chooseColours(px, max).length <= max);
});

test("a smooth change over many colours is found, and spreading the errors helps", () => {
  const w = 256, h = 256, px = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px.set([x, y, 255 - ((x + y) >> 1), 255], 4 * (y * w + x));
  const colours = chooseColours(px, 64), plain = stepsShown(px, mapColours(px, w, h, colours, false), w, h, colours);
  const spread = stepsShown(px, mapColours(px, w, h, colours, true), w, h, colours);
  assert.ok(plain > 0.5, `plain ${plain}`);
  assert.ok(spread < plain, `spread ${spread}, plain ${plain}`);
});

test("256 greys next to each other all stay as they are", async () => {
  const px = new Uint8ClampedArray(256 * 16 * 4);
  for (let i = 0; i < 256 * 16; i++) px.set([i & 255, i & 255, i & 255, 255], i * 4);
  const { blob, exact } = await smallPng(px, 256, 16);
  assert.ok(exact);
  const file = Buffer.from(await blob.arrayBuffer()), palette = file.subarray(file.indexOf("PLTE") + 4), at = file.indexOf("IDAT");
  const rows = inflateSync(file.subarray(at + 4, at + 4 + file.readUInt32BE(at - 4)));
  for (let i = 0; i < 256 * 16; i++) assert.equal(palette[3 * rows[(i >> 8) * 257 + 1 + (i & 255)]], i & 255);
});
