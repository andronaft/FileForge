// Tests for app/font-subset.js: node --test tests/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { stringsIn, simpleGlyphs, subsetGlyphs } from "../app/font-subset.js";

const bytes = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const text = (list) => list.map((u) => String.fromCharCode(...u));

test("strings of a content stream: escapes, nesting, hex, comments, dictionaries", () => {
  assert.deepEqual(text(stringsIn(bytes("BT (a\\(b\\)\\101\\7) Tj (x (y) z) Tj <48 656C6> Tj ET"))), ["a(b)A\x07", "x (y) z", "Hel`"]);
  assert.deepEqual(text(stringsIn(bytes("% (not this)\n/P <</MCID 0 /E (dict)>> BDC [(one) -20 (two)] TJ EMC"))), ["dict", "one", "two"]);
  assert.deepEqual(text(stringsIn(bytes("(line\\\nbreak\\r)"))), ["linebreak\r"]);
});

test("a picture inside the stream does not hide the text after it", () => {
  assert.deepEqual(text(stringsIn(bytes("BI /W 2 /H 2 /BPC 8 ID (\x00\xff( EI\x01 EI Q BT (after) Tj"))), ["after"]);
});

test("a stream that does not parse gives null", () => {
  for (const s of ["(never closed", "<zz>", "<41", "BI ID \x00\x01", "<< /A 1"]) assert.equal(stringsIn(bytes(s)), null, s);
});

// A font of six glyphs: 0 empty, 1–3 and 5 plain, 4 made of 1 and 5 (glyph 4 is "é": letter + accent).
function font({ long = false, mac = false, post = 0 } = {}) {
  const be = (...n) => n.flatMap((v) => [(v >> 8) & 255, v & 255]);
  const plain = (fill) => [...be(1, 0, 0, 9, 9), ...Array(8).fill(fill)];
  const both = [...be(0xffff, 0, 0, 9, 9), ...be(0x0022, 1), 0, 0, ...be(0x0002, 5), 0, 0];
  const shapes = [[], plain(1), plain(2), plain(3), both, plain(5)];
  const at = [0];
  for (const s of shapes) at.push(at[at.length - 1] + s.length);
  const head = Array(54).fill(0); head[51] = long ? 1 : 0;
  // cmap: Unicode format 4 with A→1, B→2, C→3 (one range by delta) and é→4, and the end mark
  const f4 = [...be(4, 40, 0, 6, 4, 1, 2), ...be(0x43, 0xe9, 0xffff), 0, 0, ...be(0x41, 0xe9, 0xffff), ...be(1 - 0x41, 4 - 0xe9, 1), ...be(0, 0, 0)];
  const tables = {
    GSUB: Array(40).fill(7), cmap: [...be(0, 1, 3, 1, 0, 12), ...f4], glyf: shapes.flat(), head,
    loca: at.flatMap((o) => (long ? [...be(0), ...be(o)] : be(o / 2))), maxp: [...be(1, 0, 6)],
  };
  // the same letters in a Mac table (format 0) only: é is 8E there
  if (mac) tables.cmap = [...be(0, 1, 1, 0, 0, 12), ...be(0, 262, 0), ...Array.from({ length: 256 }, (_, c) => ({ 0x41: 1, 0x42: 2, 0x43: 3, 0x8e: 4 })[c] || 0)];
  if (post) tables.post = [...be(post, 0), ...Array(28).fill(0)];
  const names = Object.keys(tables), dir = [], data = [];
  let pos = 12 + 16 * names.length;
  for (const n of names) {
    const t = tables[n], pad = (4 - (t.length % 4)) % 4;
    dir.push(...bytes(n), 0, 0, 0, 0, ...be(0, pos), ...be(0, t.length));
    data.push(...t, ...Array(pad).fill(0));
    pos += t.length + pad;
  }
  return Uint8Array.from([0, 1, 0, 0, ...be(names.length, 0, 0, 0), ...dir, ...data]);
}
function open(f) {
  const v = new DataView(f.buffer), t = {};
  for (let i = 0; i < v.getUint16(4); i++) t[String.fromCharCode(...f.subarray(12 + 16 * i, 16 + 16 * i))] = f.subarray(v.getUint32(20 + 16 * i), v.getUint32(20 + 16 * i) + v.getUint32(24 + 16 * i));
  const l = new DataView(t.loca.buffer, t.loca.byteOffset), long = t.head[51];
  const o = (g) => (long ? l.getUint32(4 * g) : 2 * l.getUint16(2 * g));
  return { t, shape: (g) => [...t.glyf.subarray(o(g), o(g + 1))] };
}

test("only the wanted shapes stay, glyph numbers do not move, parts of a letter come along", () => {
  for (const long of [false, true]) {
    const before = open(font({ long })), after = open(subsetGlyphs(font({ long }), new Set([4])));
    assert.ok(!after.t.GSUB, "tables for typesetting are dropped");
    // 0–3 always stay; 4 is made of 1 and 5
    for (const g of [1, 2, 3, 4, 5]) assert.deepEqual(after.shape(g).slice(0, before.shape(g).length), before.shape(g), `glyph ${g}`);
    const less = open(subsetGlyphs(font({ long }), new Set([2])));
    assert.deepEqual(less.shape(4), []);
    assert.deepEqual(less.shape(5), []);
    assert.equal(less.t.loca.length, before.t.loca.length);
  }
});

test("codes of a simple font lead to glyphs through its table", () => {
  assert.deepEqual([...simpleGlyphs(font(), new Set([0x41, 0x43]))].sort(), [1, 3]);
  assert.ok(simpleGlyphs(font(), new Set([0xe9])).has(4), "é in Windows encoding");
  assert.ok(simpleGlyphs(font(), new Set([0x8e])).has(4), "é in Mac encoding");
});

test("anything that is not plain TrueType is left alone", () => {
  assert.equal(subsetGlyphs(bytes("OTTO\0\x01" + "\0".repeat(40)), new Set([1])), null);
  const cut = font().slice(0, 150);
  assert.equal(subsetGlyphs(cut, new Set([1])), null);
});

test("Windows codes with a font that has only a Mac table", () => {
  assert.ok(simpleGlyphs(font({ mac: true }), new Set([0x41, 0xe9])).has(4), "é");
});

test("a letter that no table has may be found by its name: glyphs without a code stay", () => {
  for (const mac of [false, true]) {
    assert.ok(simpleGlyphs(font({ mac, post: 2 }), new Set([0x41, 0x8a])).has(5), "Š");
    assert.ok(!simpleGlyphs(font({ mac, post: 3 }), new Set([0x41, 0x8a])).has(5), "a font without names");
    assert.ok(!simpleGlyphs(font({ mac, post: 2 }), new Set([0x41, 0xe9])).has(5), "every letter is there");
  }
});

test("two pictures with binary strings between them: the text is found, or the answer is null", () => {
  const im = "q 9 0 0 9 5 5 cm BI /W 1 /H 1 /BPC 8 /CS /G ID U EI Q\n";
  assert.deepEqual(text(stringsIn(bytes(`${im}BT /F1 40 Tf 20 40 Td(\0$\0%)Tj ET\n${im}BT <4142> Tj ET`))), ["\0$\0%", "AB"]);
  assert.equal(stringsIn(bytes(`BI /W 1 ID U EI (\0$) Tj BI /W 1 ID U EI Q BT (x) Tj`)), null);
  assert.deepEqual(text(stringsIn(bytes("BI /W 1 /F /A85 ID 5sdq EI (,D>  EI ) more~> EI Q BT /F1 9 Tf (after) Tj"))), ["after"]);
});
