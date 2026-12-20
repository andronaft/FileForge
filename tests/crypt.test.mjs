// Tests for the .ffenc format in app/tools/crypt.js: node --test tests/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";

// crypt.js imports the page helpers, which read these at load time.
globalThis.location = { search: "", href: "http://localhost/", pathname: "/" };
globalThis.localStorage = { getItem: () => null, setItem() {} };
globalThis.document = { documentElement: { lang: "en" }, addEventListener() {}, querySelector: () => null };

const { encryptFile, decryptFile, readHeader, isEncrypted, generatePassword, passwordBits, WrongPasswordError } = await import("../app/tools/crypt.js");

const FAST = { iterations: 100000, chunkLog2: 10 }; // 1 KiB pieces: a few KB of data crosses many of them
const bytes = (n) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + 7) & 255; return b; };
const fileOf = (n, name = "report.pdf") => new File([bytes(n)], name, { type: "application/pdf", lastModified: 1700000000000 });
const same = async (a, b) => assert.deepEqual(new Uint8Array(await a.arrayBuffer()), new Uint8Array(await b.arrayBuffer()));

for (const size of [0, 1, 1023, 1024, 1025, 4096, 5000]) {
  test(`round trip, ${size} bytes`, async () => {
    const f = fileOf(size);
    const enc = await encryptFile(f, "correct horse", FAST);
    assert.ok(isEncrypted(new Uint8Array(await enc.slice(0, 6).arrayBuffer())));
    const dec = await decryptFile(enc, "correct horse");
    assert.equal(dec.name, "report.pdf");
    assert.equal(dec.type, "application/pdf");
    assert.equal(dec.lastModified, 1700000000000);
    await same(dec, f);
  });
}

test("the name and contents do not appear in the encrypted file", async () => {
  const f = new File(["top secret contract"], "secret-plan.txt", { type: "text/plain" });
  const text = new TextDecoder("latin1").decode(await (await encryptFile(f, "pw", FAST)).arrayBuffer());
  assert.ok(!text.includes("secret"));
});

test("two encryptions of the same file differ (random salt and nonce)", async () => {
  const f = fileOf(100);
  const a = new Uint8Array(await (await encryptFile(f, "pw", FAST)).arrayBuffer());
  const b = new Uint8Array(await (await encryptFile(f, "pw", FAST)).arrayBuffer());
  assert.notDeepEqual(a, b);
});

test("a wrong password is refused", async () => {
  const enc = await encryptFile(fileOf(3000), "right", FAST);
  await assert.rejects(decryptFile(enc, "wrong"), WrongPasswordError);
});

test("a file cut off at a piece boundary is refused", async () => {
  const f = fileOf(4096);
  const enc = await encryptFile(f, "pw", FAST);
  const { metaLen } = await readHeader(enc);
  // header + length + metadata + two whole pieces of 1024 + 16 bytes: a clean cut that only the "last" flag catches
  const cut = enc.slice(0, 36 + 4 + metaLen + 2 * (1024 + 16));
  await assert.rejects(decryptFile(cut, "pw"), /damaged or cut off/);
});

test("a changed byte anywhere is refused", async () => {
  const enc = new Uint8Array(await (await encryptFile(fileOf(2500), "pw", FAST)).arrayBuffer());
  for (const at of [3, 9, 20, 40, 60, enc.length - 1]) {
    const bad = enc.slice();
    bad[at] ^= 1;
    await assert.rejects(decryptFile(new Blob([bad]), "pw"), undefined, `byte ${at}`);
  }
});

test("pieces swapped between positions are refused", async () => {
  const enc = new Uint8Array(await (await encryptFile(fileOf(4096), "pw", FAST)).arrayBuffer());
  const { metaLen } = await readHeader(new Blob([enc]));
  const start = 40 + metaLen, step = 1040, bad = enc.slice();
  bad.set(enc.subarray(start, start + step), start + step);
  bad.set(enc.subarray(start + step, start + 2 * step), start);
  await assert.rejects(decryptFile(new Blob([bad]), "pw"), /damaged or cut off/);
});

test("a stored name cannot point outside the download folder", async () => {
  const enc = await encryptFile(fileOf(10), "pw", { ...FAST, name: "../../etc/passwd" });
  const dec = await decryptFile(enc, "pw");
  assert.ok(!dec.name.includes("/") && !dec.name.startsWith("."), dec.name);
});

test("not an .ffenc file", async () => {
  await assert.rejects(decryptFile(new Blob(["%PDF-1.7 hello world, long enough to have a header"]), "pw"), /Not a file encrypted/);
});

test("an absurd iteration count in a crafted header is refused before hashing", async () => {
  const enc = new Uint8Array(await (await encryptFile(fileOf(10), "pw", FAST)).arrayBuffer());
  new DataView(enc.buffer).setUint32(8, 0xffffffff);
  await assert.rejects(readHeader(new Blob([enc])), /does not know/);
});

test("Unicode passwords: the same password typed composed or decomposed opens the file", async () => {
  const enc = await encryptFile(fileOf(10), "пароль-é", FAST);
  await same(await decryptFile(enc, "пароль-e\u0301"), fileOf(10));
});

test("generated passwords", () => {
  const p = generatePassword();
  assert.match(p, /^[a-zA-Z2-9]{5}(-[a-zA-Z2-9]{5}){4}$/);
  assert.doesNotMatch(p, /[01lIO]/);
  assert.notEqual(p, generatePassword());
  assert.ok(passwordBits(p) >= 70);
  assert.ok(passwordBits("1234") < 40);
  assert.ok(passwordBits("aaaaaaaaaaaaaaaa") < 40);
});
