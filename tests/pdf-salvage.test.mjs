// Tests for app/pdf-salvage.js: node --test tests/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { salvagePdf as salvage } from "../app/pdf-salvage.js";

const salvagePdf = async (b) => (await salvage(b))?.bytes ?? null;

const bytes = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const str = (b) => Array.from(b, (c) => String.fromCharCode(c)).join("");
const PAGES = [1, 2, 3];
const content = (n) => `${10 + n} 0 obj\n<< /Length 30 >>\nstream\nBT (Page ${n} endobj inside) Tj ET\nendstream\nendobj\n`;
const page = (n) => `<< /Type /Page /Parent 2 0 R /Contents ${10 + n} 0 R >>`;
const TREE = "<< /Type /Pages /Count 3 /Kids [ 23 0 R 21 0 R 22 0 R ] /MediaBox [0 0 300 400] /Resources << /Font << /F1 5 0 R >> >> >>";
const head = "%PDF-1.7\n";
const plain = `${head}${PAGES.map((n) => `${content(n)}${20 + n} 0 obj\n${page(n)}\nendobj\n`).join("")}`;
const tail = `2 0 obj\n${TREE}\nendobj\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`;

const kids = (out) => [...str(out).match(/\/Kids \[ ([^\]]*) \]/)[1].matchAll(/(\d+) 0 R/g)].map((m) => Number(m[1]));
/** The table must point at the objects, otherwise the result is damaged too. */
function checkTable(out) {
  const s = str(out);
  const at = Number(/startxref\n(\d+)/.exec(s)[1]);
  assert.equal(s.slice(at, at + 4), "xref");
  s.slice(at).split("\n").slice(2).filter((l) => / n $/.test(l)).forEach((l) => assert.match(s.slice(Number(l.slice(0, 10))), /^\d+ 0 obj/));
}

test("only the table at the end is missing: all pages, in the order of the page tree", async () => {
  const out = await salvagePdf(bytes(`${plain}${tail}xref\n0 24\n00000`));
  assert.deepEqual(kids(out), [23, 21, 22]);
  checkTable(out);
});

test("pages keep the paper size and fonts they took from the page tree", async () => {
  const s = str(await salvagePdf(bytes(plain + tail)));
  const p = /\n21 0 obj([\s\S]*?)endobj/.exec(s)[1];
  assert.match(p, /\/MediaBox \[0 0 300 400\]/);
  assert.match(p, /\/Resources << \/Font << \/F1 5 0 R >> >>/);
});

test("the page tree is gone too: pages in file order, A4 as the size", async () => {
  const out = await salvagePdf(bytes(plain));
  assert.deepEqual(kids(out), [21, 22, 23]);
  assert.match(str(out), /\/MediaBox \[0 0 595 842\]/);
  checkTable(out);
});

test("cut inside the third page: the first two stay, with the word endobj inside a stream kept", async () => {
  const out = await salvagePdf(bytes(plain.slice(0, plain.indexOf("23 0 obj") + 20)));
  assert.deepEqual(kids(out), [21, 22]);
  assert.match(str(out), /\(Page 2 endobj inside\)/);
});

test("pages packed into an object stream", async () => {
  const list = [...PAGES.map((n) => [20 + n, page(n)]), [2, TREE]];
  let index = "", body = "";
  for (const [num, obj] of list) { index += `${num} ${body.length} `; body += `${obj} `; }
  const packed = str(deflateSync(Buffer.from(index + body, "latin1")));
  const file = `${head}${PAGES.map(content).join("")}30 0 obj\n<< /Type /ObjStm /N 4 /First ${index.length} /Filter /FlateDecode /Length ${packed.length} >>\nstream\n${packed}\nendstream\nendobj\n31 0 obj\n<< /Type /XRef`;
  const out = await salvagePdf(bytes(file));
  assert.deepEqual(kids(out), [23, 21, 22]);
  checkTable(out);
});

test("says when a font the pages use was in the missing part", async () => {
  assert.equal((await salvage(bytes(plain + tail))).lostFonts, true);
  assert.equal((await salvage(bytes(`${plain}${tail}5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`))).lostFonts, false);
});

test("nothing to save: a web page, zeros, a file with no complete page, an encrypted file", async () => {
  assert.equal(await salvagePdf(bytes("<!DOCTYPE html><html></html>")), null);
  assert.equal(await salvagePdf(new Uint8Array(5000)), null);
  assert.equal(await salvagePdf(bytes(plain.slice(0, 60))), null);
  assert.equal(await salvagePdf(bytes(`${plain}${tail}trailer << /Encrypt 9 0 R >>`)), null);
});
