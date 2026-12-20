// The browser's .ffenc files open with the stand-alone scripts/ffdecrypt.py: node --test tests/*.test.mjs
// Skipped when Python or its cryptography package is missing (CI installs it).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

globalThis.location = { search: "", href: "http://localhost/", pathname: "/" };
globalThis.localStorage = { getItem: () => null, setItem() {} };
globalThis.document = { documentElement: { lang: "en" }, addEventListener() {}, querySelector: () => null };

const { encryptFile } = await import("../app/tools/crypt.js");
const script = new URL("../scripts/ffdecrypt.py", import.meta.url).pathname;
const hasPython = spawnSync("python3", ["-c", "import cryptography"]).status === 0;

test("scripts/ffdecrypt.py opens what the browser encrypted", { skip: !hasPython && "python3 with cryptography not installed" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ffenc-"));
  try {
    for (const size of [0, 1024, 2048, 3001]) {
      const data = new Uint8Array(size).map((_, i) => (i * 7) & 255);
      const enc = await encryptFile(new File([data], `Файл ${size}.bin`), "пароль é", { chunkLog2: 10, iterations: 100000 });
      const src = join(dir, `${size}.ffenc`);
      writeFileSync(src, new Uint8Array(await enc.arrayBuffer()));
      const r = spawnSync("python3", [script, "--password-env", "FFPW", "-o", dir, src], { env: { ...process.env, FFPW: "пароль e\u0301" }, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(new Uint8Array(readFileSync(join(dir, `Файл ${size}.bin`))), data);
    }
    const bad = spawnSync("python3", [script, "--password-env", "FFPW", "-o", dir, join(dir, "3001.ffenc")], { env: { ...process.env, FFPW: "wrong" }, encoding: "utf8" });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /wrong password/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
