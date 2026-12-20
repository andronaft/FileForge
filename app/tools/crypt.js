// Encrypt and decrypt any file with a password: AES-256-GCM from the browser's Web Crypto, nothing else.
//
// File format (.ffenc), documented in docs/ENCRYPTION.md with a stand-alone Python decryptor (scripts/ffdecrypt.py):
//
//   header, 36 bytes   "FFENC1" · KDF id (1 = PBKDF2-HMAC-SHA256) · log2 of the chunk size · iterations (u32 BE)
//                      · salt (16 bytes) · nonce prefix (8 bytes)
//   meta length        u32 BE, the length of the sealed metadata that follows
//   sealed metadata    JSON {name, type, lastModified, size}: chunk number 0
//   sealed chunks      the file in pieces of `chunk size` bytes (the last one shorter, maybe empty): chunk 1, 2, …
//
// Every piece is sealed with AES-256-GCM under the key PBKDF2 makes from the password and salt. Its nonce is the
// nonce prefix followed by its number (u32 BE), and its additional data is the header, its number and a byte that is
// 1 for the last piece only: pieces cannot be swapped, reordered or cut off at the end without decryption failing.
import { el, field, checkbox, formatBytes, plural, guessType, t } from "../util.js";
import { copyButton } from "./data.js";
import { unique } from "./files.js";

const MAGIC = [0x46, 0x46, 0x45, 0x4e, 0x43, 0x31]; // "FFENC1"
const HEADER = 36;
const KDF_PBKDF2_SHA256 = 1;
export const ITERATIONS = 600000; // OWASP's figure for PBKDF2-HMAC-SHA256
const MIN_ITERATIONS = 100000, MAX_ITERATIONS = 10000000; // a crafted file must not make the page hash for minutes
const CHUNK_LOG2 = 22; // 4 MiB
const TAG = 16;

export class WrongPasswordError extends Error {}

const subtle = () => {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error("This page cannot encrypt: the browser offers Web Crypto only on https:// pages and in the extension");
  return s;
};

async function deriveKey(password, salt, iterations) {
  const base = await subtle().importKey("raw", new TextEncoder().encode(password.normalize("NFC")), "PBKDF2", false, ["deriveKey"]);
  return subtle().deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

function nonce(prefix, n) {
  const iv = new Uint8Array(12);
  iv.set(prefix);
  new DataView(iv.buffer).setUint32(8, n);
  return iv;
}

function aad(header, n, last) {
  const a = new Uint8Array(header.length + 5);
  a.set(header);
  new DataView(a.buffer).setUint32(header.length, n);
  a[header.length + 4] = last ? 1 : 0;
  return a;
}

/** True when the first bytes are a FileForge encrypted file. */
export function isEncrypted(bytes) {
  return bytes.length >= MAGIC.length && MAGIC.every((b, i) => bytes[i] === b);
}

/**
 * The file sealed with `password`, as a Blob of type application/octet-stream.
 * opts: iterations, chunkLog2 (10–24), name (stored instead of the file's own), onProgress(fraction), signal.
 */
export async function encryptFile(file, password, opts = {}) {
  if (!password) throw new Error("Type a password");
  const iterations = opts.iterations || ITERATIONS, chunkLog2 = opts.chunkLog2 || CHUNK_LOG2, chunk = 2 ** chunkLog2;
  const header = new Uint8Array(HEADER), view = new DataView(header.buffer);
  header.set(MAGIC);
  header[6] = KDF_PBKDF2_SHA256;
  header[7] = chunkLog2;
  view.setUint32(8, iterations);
  crypto.getRandomValues(header.subarray(12, 36));
  const salt = header.slice(12, 28), prefix = header.slice(28, 36);
  const key = await deriveKey(password, salt, iterations);
  const seal = async (n, data, last) => new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv: nonce(prefix, n), additionalData: aad(header, n, last) }, key, data));

  const meta = new TextEncoder().encode(JSON.stringify({ name: opts.name ?? file.name ?? "file", type: file.type || "", lastModified: file.lastModified || Date.now(), size: file.size }));
  const sealedMeta = await seal(0, meta, false);
  const metaLen = new Uint8Array(4);
  new DataView(metaLen.buffer).setUint32(0, sealedMeta.length);
  const parts = [header, metaLen, sealedMeta];
  let n = 1;
  for (let at = 0; ; at += chunk, n++) {
    if (opts.signal?.aborted) throw new Error("Cancelled");
    const end = Math.min(file.size, at + chunk), last = end >= file.size;
    parts.push(await seal(n, new Uint8Array(await file.slice(at, end).arrayBuffer()), last));
    opts.onProgress?.(file.size ? end / file.size : 1);
    if (last) break;
  }
  return new Blob(parts, { type: "application/octet-stream" });
}

/** Reads the header of an encrypted file. Throws when it is not one, or one this version cannot read. */
export async function readHeader(blob) {
  const header = new Uint8Array(await blob.slice(0, HEADER + 4).arrayBuffer());
  if (header.length < HEADER + 4 || !isEncrypted(header)) throw new Error("Not a file encrypted by FileForge (.ffenc)");
  const view = new DataView(header.buffer);
  const kdf = header[6], chunkLog2 = header[7], iterations = view.getUint32(8), metaLen = view.getUint32(HEADER);
  if (kdf !== KDF_PBKDF2_SHA256 || chunkLog2 < 10 || chunkLog2 > 24 || iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS || metaLen < TAG || metaLen > 65536 + TAG) {
    throw new Error("This encrypted file uses settings this version of FileForge does not know, or it is damaged");
  }
  return { header: header.slice(0, HEADER), chunkLog2, iterations, metaLen, salt: header.slice(12, 28), prefix: header.slice(28, 36) };
}

/** The original file back, with its name, type and date. Throws WrongPasswordError for a wrong password. */
export async function decryptFile(blob, password, opts = {}) {
  if (!password) throw new Error("Type the password");
  const h = await readHeader(blob);
  const key = await deriveKey(password, h.salt, h.iterations);
  const open = async (n, data, last) => new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: nonce(h.prefix, n), additionalData: aad(h.header, n, last) }, key, data));

  let at = HEADER + 4;
  let meta;
  try {
    meta = JSON.parse(new TextDecoder().decode(await open(0, new Uint8Array(await blob.slice(at, at + h.metaLen).arrayBuffer()), false)));
  } catch (_) {
    throw new WrongPasswordError("Wrong password, or the file is damaged");
  }
  at += h.metaLen;
  const step = 2 ** h.chunkLog2 + TAG, parts = [];
  if (at >= blob.size) throw new Error("The encrypted file is cut off");
  for (let n = 1; at < blob.size; n++) {
    if (opts.signal?.aborted) throw new Error("Cancelled");
    const end = Math.min(blob.size, at + step), last = end === blob.size;
    try { parts.push(await open(n, new Uint8Array(await blob.slice(at, end).arrayBuffer()), last)); }
    catch (_) { throw new Error(t("The encrypted file is damaged or cut off (at {pos})", { pos: formatBytes(at) })); }
    opts.onProgress?.(end / blob.size);
    at = end;
  }
  const name = String(meta.name || "file").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").replace(/^\.+/, "") || "file";
  const out = new File(parts, name, { type: meta.type || guessType(name), lastModified: Number(meta.lastModified) || Date.now() });
  if (Number.isFinite(meta.size) && meta.size !== out.size) throw new Error("The encrypted file is damaged or cut off");
  return out;
}

// ---------- passwords ----------

// No 0/O, 1/l/I: a password read out over the phone or copied from paper comes out the same.
const ALPHABET = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** Five groups of five random characters, about 145 bits. Rejection sampling keeps every character equally likely. */
export function generatePassword(groups = 5, size = 5) {
  const out = [], limit = 256 - (256 % ALPHABET.length), buf = new Uint8Array(1);
  for (let g = 0; g < groups; g++) {
    let s = "";
    while (s.length < size) { crypto.getRandomValues(buf); if (buf[0] < limit) s += ALPHABET[buf[0] % ALPHABET.length]; }
    out.push(s);
  }
  return out.join("-");
}

/** A rough strength estimate in bits: the length times the size of the character classes used, minus repeats. */
export function passwordBits(pw) {
  if (!pw) return 0;
  const chars = [...pw];
  let pool = 0;
  if (/\p{Ll}/u.test(pw)) pool += 26;
  if (/\p{Lu}/u.test(pw)) pool += 26;
  if (/\d/.test(pw)) pool += 10;
  if (/[^\p{L}\d]/u.test(pw)) pool += 33;
  if (/[^\u0000-\u007f]/.test(pw)) pool += 33; // Cyrillic and other scripts
  const unique = new Set(chars).size;
  return Math.round(Math.min(chars.length, unique * 1.5) * Math.log2(Math.max(pool, 2)));
}

function strength(pw) {
  const bits = passwordBits(pw);
  if (!pw) return ["", ""];
  if (bits < 40) return [t("Weak: a computer can guess this quickly"), "bad"];
  if (bits < 70) return [t("Fair: fine for a day, better longer for anything that matters"), ""];
  return [t("Strong password"), "ok"];
}

/** A password field that is never remembered, with a Show checkbox. */
function passwordInput(label, hint) {
  const input = el("input", { type: "password", autocomplete: "new-password", spellcheck: "false", "data-noremember": "" });
  return { input, wrap: field(label, input, hint) };
}

// ---------- tools ----------

const encryptTool = {
  id: "encrypt",
  title: "Encrypt files",
  description: "Lock any file with a password before you send it or put it on a cloud drive or a USB stick: AES-256, on your device. Only someone with the password can open it, here or with the free decryptor script.",
  keywords: ["encrypt", "password", "lock", "protect", "secure", "aes", "cipher", "secret", "private", "зашифрувати", "шифрування", "пароль", "захистити"],
  accept: "*/*",
  hint: "Any files: documents, photos, archives",
  runLabel: "Encrypt",
  renderOptions(root, files) {
    const pw = passwordInput("Password", "Nobody can recover a forgotten password, not even FileForge");
    const again = passwordInput("Repeat the password");
    const show = checkbox("Show", false);
    show.input.setAttribute("data-noremember", "");
    show.input.addEventListener("change", () => { for (const i of [pw.input, again.input]) i.type = show.input.checked ? "text" : "password"; });
    const meter = el("div", { class: "stat" });
    const paint = () => {
      const [text, cls] = strength(pw.input.value);
      const mismatch = again.input.value && again.input.value !== pw.input.value;
      meter.textContent = mismatch ? t("The passwords do not match") : text;
      meter.className = `stat ${mismatch ? "bad" : cls}`.trim();
    };
    const gen = el("button", { type: "button", text: "Generate a strong password", onclick: () => {
      const p = generatePassword();
      pw.input.value = again.input.value = p;
      show.input.checked = true;
      show.input.dispatchEvent(new Event("change"));
      paint();
    } });
    const copy = copyButton(() => pw.input.value, "Copy password");
    for (const i of [pw.input, again.input]) i.addEventListener("input", paint);
    const one = checkbox("Put all files into one encrypted archive", files.length > 1);
    const hide = checkbox("Hide the file name too (the encrypted file gets a neutral name)", false);
    root.append(
      el("div", { class: "row", "data-noremember": "" }, [pw.wrap, again.wrap, show.label]),
      el("div", { class: "row actions", "data-noremember": "" }, [gen, copy]),
      meter,
      el("div", { class: "row" }, [files.length > 1 ? one.label : null, hide.label]),
      el("div", { class: "stat", text: "Send the password another way than the file: a call, a message in another app, in person." }),
    );
    this.ui = { pw: pw.input, again: again.input, one, hide };
  },
  async run(files, _root, progress) {
    const u = this.ui, password = u.pw.value;
    if (!password) throw new Error("Type a password");
    if (password !== u.again.value) throw new Error("The passwords do not match");
    let inputs = files;
    if (files.length > 1 && u.one.input.checked) {
      const zip = new JSZip(), used = new Set();
      for (const f of files) zip.file(unique(f.name, used), f, { date: new Date(f.lastModified || Date.now()) });
      inputs = [new File([await zip.generateAsync({ type: "blob", compression: "STORE" })], "files.zip", { type: "application/zip" })];
    }
    progress?.start(inputs.length);
    const out = [];
    for (const [i, f] of inputs.entries()) {
      await progress?.tick(f.name);
      const blob = await encryptFile(f, password, { signal: progress?.signal, onProgress: (x) => { if (f.size > 8e6) progress?.part(x, `${f.name} · ${Math.round(x * 100)}%`); } });
      const name = u.hide.input.checked ? `encrypted${inputs.length > 1 ? `-${i + 1}` : ""}.ffenc` : `${f.name}.ffenc`;
      out.push({ name, blob, note: inputs !== files ? plural(files.length, "file") : formatBytes(f.size) });
    }
    return out;
  },
};

const decryptTool = {
  id: "decrypt",
  title: "Decrypt files",
  description: "Open a .ffenc file someone encrypted with FileForge: type the password and get the original file back with its name.",
  keywords: ["decrypt", "unlock", "password", "open encrypted", "ffenc", "розшифрувати", "відкрити", "пароль"],
  accept: ".ffenc",
  hint: "Encrypted .ffenc files",
  runLabel: "Decrypt",
  renderOptions(root, files) {
    const pw = passwordInput("Password");
    const show = checkbox("Show", false);
    show.input.setAttribute("data-noremember", "");
    show.input.addEventListener("change", () => { pw.input.type = show.input.checked ? "text" : "password"; });
    const info = el("div", { class: "stat" });
    root.append(el("div", { class: "row", "data-noremember": "" }, [pw.wrap, show.label]), info);
    (async () => {
      const lines = [];
      for (const f of files) {
        try { await readHeader(f); lines.push(`${f.name}: ${t("encrypted, {size}", { size: formatBytes(f.size) })}`); }
        catch (err) { lines.push(`${f.name}: ${t(err.message)}`); }
      }
      info.replaceChildren(...lines.map((text) => el("div", { text })));
    })();
    this.ui = { pw: pw.input };
  },
  async run(files, _root, progress) {
    const password = this.ui.pw.value;
    if (!password) throw new Error("Type the password");
    const out = [];
    for (const f of files) {
      await progress?.tick(f.name);
      const file = await decryptFile(f, password, { signal: progress?.signal, onProgress: (x) => { if (f.size > 8e6) progress?.part(x, `${f.name} · ${Math.round(x * 100)}%`); } });
      out.push({ name: file.name, blob: file, note: formatBytes(file.size) });
    }
    return out;
  },
};

export const cryptTools = [encryptTool, decryptTool];
