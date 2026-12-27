// Hidden rows and columns of an Excel sheet, as Privacy check counts them.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

// The app's modules look at the page while they load; nothing here draws, so empty stand-ins are enough.
const blank = () => new Proxy(function () {}, { get: (_, k) => (k === Symbol.toPrimitive ? () => "" : k === Symbol.iterator ? [][Symbol.iterator].bind([]) : blank()), apply: () => blank(), set: () => true });
globalThis.location = new URL("http://localhost/app/index.html");
for (const name of ["document", "window", "localStorage"]) if (!(name in globalThis)) globalThis[name] = blank();
globalThis.PDFLib = createRequire(import.meta.url)("../vendor/pdf-lib.min.js");
const { hiddenCells } = await import("../app/tools/privacy.js");
const sheet = (cols, rows) => `<worksheet><cols>${cols}</cols><sheetData>${rows}</sheetData></worksheet>`;

test("hidden rows and columns count only when they hold something", () => {
  const rows = '<row r="1"><c r="A1"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="AB1" s="3"/></row><row r="2" hidden="1"><c r="A2"><v>3</v></c></row><row r="3" hidden="1"/><row r="4" hidden="0"><c r="D4"><v>1</v></c></row>';
  assert.deepEqual(hiddenCells(sheet('<col min="3" max="3" hidden="1" width="9"/><col min="5" max="16384" hidden="1"/>', rows)), { rows: 1, columns: ["C"] });
  assert.deepEqual(hiddenCells(sheet('<col min="1" max="2" width="9"/>', "<row r=\"1\"><c r=\"A1\"><v>1</v></c></row>")), { rows: 0, columns: [] });
});

test("other ways to write the same", () => {
  assert.deepEqual(hiddenCells(sheet("<col min='2' max='2' hidden='1'/><col min='4' max='4' width='0'/>", "<row><c><v>1</v></c><c><v>2</v></c><c/><c t='inlineStr'><is><t>x</t></is></c></row><row ht='0'><c><f>A1</f></c></row>")), { rows: 1, columns: ["B", "D"] });
  assert.deepEqual(hiddenCells(sheet('<col min="2" max="2" hidden="1"/>', '<row r="1" hidden="1"><c r="A1" s="1"/><c r="B1" s="1"></c></row>')), { rows: 0, columns: [] }); // only formatting
});

test("a damaged sheet does not hang", () => {
  const from = performance.now();
  hiddenCells(sheet('<col min="2" max="2" hidden="1"/>', "<c ".repeat(100000)));
  hiddenCells(sheet('<col min="1" max="16384" hidden="1"/>'.repeat(3000), '<row r="1"><c r="A1"><v>1</v></c></row>'));
  assert.ok(performance.now() - from < 3000);
});

test("a long sheet is read quickly", () => {
  const rows = Array.from({ length: 200000 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>1</v></c><c r="B${i + 1}"><v>2</v></c></row>`).join("");
  const from = performance.now();
  assert.deepEqual(hiddenCells(sheet('<col min="2" max="2" hidden="1"/>', rows)).columns, ["B"]);
  assert.ok(performance.now() - from < 3000);
});
