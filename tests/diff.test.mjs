// Tests for app/diff.js: node --test tests/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { documentWords, compareWords } from "../app/diff.js";

/** Text broken into lines of `width` letters and pages of `rows` lines, with a header and a page number. */
function layOut(text, width, rows, header, hyphens = false) {
  const lines = [];
  let line = "";
  for (let w of text.split(" ")) {
    if ((line + " " + w).length > width && line) {
      if (hyphens && w.length > 8) { lines.push(`${line} ${w.slice(0, 4)}-`); line = w.slice(4); continue; }
      lines.push(line); line = w;
    } else line = line ? `${line} ${w}` : w;
  }
  lines.push(line);
  const out = [];
  for (let p = 0; p * rows < lines.length; p++) out.push({ page: p + 1, text: header }, ...lines.slice(p * rows, (p + 1) * rows).map((t) => ({ page: p + 1, text: t })), { page: p + 1, text: `Page ${p + 1}` });
  return out;
}
const base = Array.from({ length: 60 }, (_, i) => `Clause ${i + 1}. The tenant number ${i * 7} shall inform the landlord about circumstances of kind ${String.fromCharCode(97 + (i % 26))}${i} within reasonable time.`).join(" ");
const changes = (a, b) => compareWords(documentWords(a), documentWords(b)).filter((p) => p.type === "change").map((p) => `${p.del.map((w) => w.text).join(" ")} > ${p.add.map((w) => w.text).join(" ")}`);

test("the same text in other lines, pages and hyphenation has no changes", () => {
  assert.deepEqual(changes(layOut(base, 70, 20, "Lease agreement"), layOut(base, 52, 33, "Lease agreement", true)), []);
});

test("only the changed words are reported, however the lines move", () => {
  const next = base.replace("Clause 3. The tenant", "Clause 3. Subject to clause nine, the tenant").replace("tenant number 70 shall", "tenant number 75 shall").replace("Clause 40. The tenant number 273 shall inform", "Clause 40. The tenant number 273 shall not inform");
  assert.deepEqual(changes(layOut(base, 70, 20, "Lease agreement"), layOut(next, 70, 20, "Lease agreement")), ["The > Subject to clause nine, the", "70 > 75", " > not"]);
});

test("a page number written before the text of the page is left out too", () => {
  const first = (lines) => [...new Set(lines.map((l) => l.page))].flatMap((p) => { const on = lines.filter((l) => l.page === p); return [on[0], on[on.length - 1], ...on.slice(1, -1)]; });
  assert.deepEqual(changes(first(layOut(base, 70, 20, "Lease")), first(layOut(base, 64, 20, "Lease"))), []);
});

test("lines at the edge of a page that differ in an amount are not taken for a header", () => {
  const pages = (sums) => sums.flatMap((n, i) => [{ page: i + 1, text: "Invoice" }, { page: i + 1, text: `Total due EUR ${n}` }, { page: i + 1, text: `${i + 1} / ${sums.length}` }]);
  assert.deepEqual(changes(pages([500, 720, 810, 95]), pages([500, 720, 870, 95])), ["810 > 870"]);
});

test("a change in the header is reported once", () => {
  assert.deepEqual(changes(layOut(base, 70, 20, "Draft 3"), layOut(base, 70, 20, "Draft 4")), ["3 > 4"]);
});

test("pages of a change are the pages it is on", () => {
  const a = documentWords(layOut(base, 70, 20, "Lease")), b = documentWords(layOut(base.replace("kind h59", "kind zz"), 70, 20, "Lease"));
  const [c] = compareWords(a, b).filter((p) => p.type === "change");
  assert.ok(c.add[0].page > 3);
  assert.equal(c.add[0].page, c.del[0].page);
});

test("a rewritten sentence is one change", () => {
  const got = changes([{ page: 1, text: "Start here. The deposit must be paid to the bank of the owner before moving. End here." }], [{ page: 1, text: "Start here. No money is due to the agent or helper of any party. End here." }]);
  assert.ok(got.length <= 2, got.join(" | "));
});

test("unrelated long texts give up instead of hanging", () => {
  const mk = (s) => documentWords(Array.from({ length: 900 }, (_, i) => ({ page: 1, text: `${s}${i} ${s}x${i} ${s}y${i} ${s}z${i}` })));
  assert.equal(compareWords(mk("a"), mk("b"), 3000), null);
});
