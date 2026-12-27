import test from "node:test";
import assert from "node:assert/strict";
import { textSpan, findIn, findAcross } from "../app/text-span.js";

// Letter widths of a Helvetica-like font; the other fonts are a wider and an even one.
const W = { i: 0.22, l: 0.22, " ": 0.28, W: 0.94, M: 0.83, t: 0.28, f: 0.28 };
const sans = (s) => [...s].reduce((n, c) => n + (W[c] ?? 0.55), 0);
const measure = (font, s) => (/Courier/.test(font) ? s.length * 0.6 : sans(s) * (/Times/.test(font) ? 0.9 : 1));

test("the span covers the word although letters differ in width", () => {
  for (const [text, word] of [["iiii llll iiii Margaret WWWW MMMM", "Margaret"], ["WWWW MMMM Margaret iiii llll", "Margaret"], ["till little illicit fill 4149 4993", "4149 4993"]]) {
    const a = text.indexOf(word), size = 11, width = sans(text) * size;
    const [x0, x1] = textSpan(text, a, a + word.length, width, size, measure);
    assert.ok(x0 <= sans(text.slice(0, a)) * size && x1 >= sans(text.slice(0, a + word.length)) * size, text);
  }
});

test("justified text: the extra room is in the spaces", () => {
  const text = "Will bill Margaret Williams today", word = "Margaret", size = 10, extra = 6, a = text.indexOf(word);
  const at = (n) => sans(text.slice(0, n)) * size + extra * (text.slice(0, n).split(" ").length - 1);
  const [x0, x1] = textSpan(text, a, a + word.length, at(text.length), size, measure);
  assert.ok(x0 <= at(a) && x1 >= at(a + word.length));
});

test("the span stays inside the piece", () => {
  const [x0, x1] = textSpan("word", 0, 4, 40, 10, measure);
  assert.deepEqual([x0, x1], [0, 40]);
});

test("finds a word, also with spaced-out letters, but not across ordinary words", () => {
  assert.deepEqual(findIn("Dear Margaret, dear MARGARET", "margaret"), [[5, 13], [20, 28]]);
  assert.deepEqual(findIn("To M a r g a r e t now", "margaret"), [[3, 18]]);
  assert.deepEqual(findIn("J a n e  D o e", "jane doe"), [[0, 14]]);
  assert.deepEqual(findIn("an number of can nery", "ann"), []);
  assert.deepEqual(findIn("a+b (c) 1.5", "(c) 1.5"), [[4, 11]]);
});

test("finds a name broken over two lines", () => {
  assert.deepEqual(findAcross("signed by Margaret ", "Williams today", "margaret williams"), [[10, 8]]);
  assert.deepEqual(findAcross("signed by Marga-", " ret today", "margaret"), [[10, 4]]);
  assert.deepEqual(findAcross("signed by Marga", "ret today", "margaret"), []);
  assert.deepEqual(findAcross("Anna-", "Maria", "anna-maria"), [[0, 5]]);
});
