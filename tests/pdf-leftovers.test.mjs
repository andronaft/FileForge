// What is left in a PDF after pages are removed or rebuilt as pictures. Works on small PDFs built here with pdf-lib.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

// The app's modules look at the page while they load; nothing here draws, so empty stand-ins are enough.
const blank = () => new Proxy(function () {}, { get: (_, k) => (k === Symbol.toPrimitive ? () => "" : k === Symbol.iterator ? [][Symbol.iterator].bind([]) : blank()), apply: () => blank(), set: () => true });
globalThis.location = new URL("http://localhost/app/index.html");
for (const name of ["document", "window", "localStorage"]) if (!(name in globalThis)) globalThis[name] = blank();
globalThis.PDFLib = createRequire(import.meta.url)("../vendor/pdf-lib.min.js");
const { unusedContent, withTwins, pageView } = await import("../app/tools/pdf.js");
const { PDFDocument, PDFName, StandardFonts } = PDFLib;
const N = (k) => PDFName.of(k);

const make = async (texts) => {
  const doc = await PDFDocument.create(), font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of texts) doc.addPage([600, 800]).drawText(text, { x: 50, y: 700, font });
  return doc;
};
const again = async (doc) => PDFDocument.load(await doc.save({ useObjectStreams: false }));

test("a whole document has no leftovers", async () => {
  assert.deepEqual(unusedContent(await again(await make(["one", "two"]))), { pictures: 0, blocks: 0 });
});

test("the text of a page that was only taken out of the page tree is found", async () => {
  const doc = await again(await make(["one", "secret"]));
  doc.removePage(1);
  assert.deepEqual(unusedContent(await again(doc)), { pictures: 0, blocks: 1 });
});

test("also when a named destination still leads to that page", async () => {
  const doc = await again(await make(["one", "secret"])), ref = doc.getPage(1).ref;
  doc.removePage(1);
  doc.catalog.set(N("Dests"), doc.context.obj({ old: [ref, "Fit"] }));
  assert.deepEqual(unusedContent(await again(doc)), { pictures: 0, blocks: 1 });
});

test("pages that draw the same content are rebuilt together, a shared q or Q does not count", async () => {
  const doc = await again(await make(["spread", "other", "third"])), [a, b, c] = doc.getPages().map((p) => p.node), ctx = doc.context;
  assert.deepEqual([...withTwins(doc, new Set([0]))], [0]);
  const save = ctx.register(ctx.stream("q 1 0 0 1 0 0 cm\n"));
  for (const p of [a, c]) p.Contents().insert(0, save);
  assert.deepEqual([...withTwins(doc, new Set([0]))], [0]);
  b.set(N("Contents"), a.get(N("Contents")));
  assert.deepEqual([...withTwins(doc, new Set([0]))], [0, 1]);
});

test("a spread drawn as one form on two pages is rebuilt on both, a letterhead only where it was picked", async () => {
  const make2 = async (size, form, places) => {
    const from = await PDFDocument.create(); from.addPage(form).drawText("Shared", { x: 40, y: 40, font: await from.embedFont(StandardFonts.Helvetica) });
    const doc = await PDFDocument.create(), [shared] = await doc.embedPdf(await from.save());
    for (const [x, y, scale] of places) doc.addPage(size).drawPage(shared, { x, y, xScale: scale, yScale: scale });
    return again(doc);
  };
  const twins = (doc) => [...withTwins(doc, new Set([0]))].sort();
  assert.deepEqual(twins(await make2([600, 800], [1200, 800], [[0, 0, 1], [-600, 0, 1], [0, 0, 1]])), [0, 1]);
  assert.deepEqual(twins(await make2([600, 800], [617, 817], [[-8.5, -8.5, 1], [-8.5, -8.5, 1]])), [0]); // with bleed
  assert.deepEqual(twins(await make2([600, 800], [1000, 400], [[50, 700, 0.1], [450, 20, 0.1]])), [0]); // a logo
  const doc = await make2([600, 800], [1200, 800], [[0, 0, 1], [0, 0, 1]]); // the second page lists the form but does not draw it
  doc.getPage(1).node.set(N("Contents"), doc.context.register(doc.context.stream("(a \\) /X Do) Tj q Q")));
  assert.deepEqual(twins(doc), [0]);
});

test("the view is the crop box within the page, whichever way its corners are written", async () => {
  const doc = await make(["x"]), page = doc.getPage(0), size = () => { const { width, height, box } = pageView(page); return [box.x, box.y, width, height]; };
  page.node.set(N("CropBox"), doc.context.obj([-600, 0, 600, 800]));
  assert.deepEqual(size(), [0, 0, 600, 800]);
  page.node.set(N("MediaBox"), doc.context.obj([0, 800, 600, 0]));
  page.node.set(N("CropBox"), doc.context.obj([10, 20, 300, 400]));
  assert.deepEqual(size(), [10, 20, 290, 380]);
});
