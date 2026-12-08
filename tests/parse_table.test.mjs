// Tests for parseTable() in app/tools/data.js: node --test tests/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";

// data.js imports the page helpers, which read these at load time.
globalThis.location = { search: "", href: "http://localhost/", pathname: "/" };
globalThis.localStorage = { getItem: () => null, setItem() {} };
globalThis.document = { documentElement: { lang: "en" }, addEventListener() {}, querySelector: () => null };

const { parseTable } = await import("../app/tools/data.js");
const rows = (text) => parseTable(text).rows;

test("Markdown rows whose first cell starts with two dashes are kept", () => {
  const md = "| Option | Meaning |\n| --- | --- |\n| --help | Show help |\n| -v | Verbose |\n| --version | Print version |";
  assert.deepEqual(rows(md), [["Option", "Meaning"], ["--help", "Show help"], ["-v", "Verbose"], ["--version", "Print version"]]);
});

test("cells that are only dashes are kept as data", () => {
  assert.deepEqual(rows("| a | b |\n| --- | --- |\n| -- | --- |"), [["a", "b"], ["--", "---"]]);
});

test("alignment rows, tight rows, a leading blank line and no delimiter row", () => {
  assert.deepEqual(rows("| a | b |\n|:--|--:|\n| 1 | 2 |"), [["a", "b"], ["1", "2"]]);
  assert.deepEqual(rows("| a | b |\n|---|---|\n| x | y |"), [["a", "b"], ["x", "y"]]);
  assert.deepEqual(rows("\n| a | b |\n| --- | --- |\n| 1 | 2 |"), [["a", "b"], ["1", "2"]]);
  assert.deepEqual(rows("| a | b |\n| 1 | 2 |"), [["a", "b"], ["1", "2"]]);
});

test("escaped pipes stay inside the cell", () => {
  assert.deepEqual(rows("| a | b |\n| --- | --- |\n| x \\| y | z |"), [["a", "b"], ["x | y", "z"]]);
});
