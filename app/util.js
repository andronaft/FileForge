// Shared helpers for FileForge tools.
import { t, plural } from "./i18n.js";
export { t, plural };

// Attributes whose values are user-visible text and therefore translated.
const TEXT_ATTRS = new Set(["title", "placeholder", "aria-label"]);

export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = t(v);
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else if (v === true) node.setAttribute(k, "");
    else if (v !== false && v != null) node.setAttribute(k, TEXT_ATTRS.has(k) ? t(v) : v);
  }
  for (const c of [].concat(children)) {
    if (c == null) continue;
    node.append(c instanceof Node ? c : document.createTextNode(typeof c === "string" ? t(c) : String(c)));
  }
  return node;
}

export function formatBytes(n) {
  if (!Number.isFinite(n)) return "";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n < 10 && i > 0 ? n.toFixed(2) : n < 100 && i > 0 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

const TYPES = { jpg: "image/jpeg", jpeg: "image/jpeg", jfif: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", bmp: "image/bmp", svg: "image/svg+xml", avif: "image/avif", ico: "image/x-icon", tif: "image/tiff", tiff: "image/tiff", heic: "image/heic", heif: "image/heif", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", xls: "application/vnd.ms-excel", ods: "application/vnd.oasis.opendocument.spreadsheet", mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm", mkv: "video/x-matroska", zip: "application/zip", mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", flac: "audio/flac", aac: "audio/aac", pdf: "application/pdf", md: "text/markdown", markdown: "text/markdown", txt: "text/plain", csv: "text/csv", tsv: "text/tab-separated-values", json: "application/json", html: "text/html" };

/** MIME type guessed from the file name; files dragged from some apps and network shares arrive with an empty type. */
export function guessType(name) {
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  return TYPES[ext] || "";
}

/** The file itself, or a copy with the type filled in from its extension when the browser left it empty. */
export function withType(file) {
  if (file.type || !guessType(file.name)) return file;
  return new File([file], file.name, { type: guessType(file.name), lastModified: file.lastModified });
}

export function baseName(name) {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(0, i) : name;
}

// In the FileForge phone app the page is served by the app itself, which takes the file here and shows its own
// Save / Send sheet. The token in the address proves the request comes from this page. The app serves the page from
// 127.0.0.1 only, so anywhere else (the public site opened with ?view=app&t=…) files are never sent: they download.
const APP_TOKEN = (() => {
  const params = new URLSearchParams(location.search);
  if (params.get("view") !== "app" || location.hostname !== "127.0.0.1") return null;
  const tok = params.get("t");
  try { if (tok) sessionStorage.setItem("fileforge.app.t", tok); return tok || sessionStorage.getItem("fileforge.app.t"); } catch (_) { return tok; }
})();

export function download(blob, name) {
  if (APP_TOKEN) {
    // If the app refuses or cannot be reached, the file still reaches the person as an ordinary download.
    fetch(`/__save?t=${encodeURIComponent(APP_TOKEN)}&name=${encodeURIComponent(name)}`, {
      method: "POST", body: blob, headers: { "Content-Type": blob.type || "application/octet-stream" },
    }).then((r) => { if (!r.ok) browserDownload(blob, name); }, () => browserDownload(blob, name));
    return;
  }
  browserDownload(blob, name);
}

function browserDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = el("a", { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export async function zipFiles(files) {
  const zip = new JSZip();
  const used = new Set();
  for (const f of files) {
    let name = f.name;
    let i = 1;
    while (used.has(name)) name = `${baseName(f.name)} (${i++})${f.name.slice(baseName(f.name).length)}`;
    used.add(name);
    zip.file(name, f.blob);
  }
  return zip.generateAsync({ type: "blob", compression: "DEFLATE", compressionOptions: { level: 6 } });
}

let toastTimer;
export function toast(message, kind = "info") {
  const box = document.getElementById("toast");
  box.textContent = t(message);
  box.className = `toast toast-${kind}`;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { box.hidden = true; }, kind === "error" ? 6000 : 3000);
}

export function readAsText(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsText(file);
  });
}

/**
 * Text from bytes whatever the encoding: UTF-8 (with or without a BOM), UTF-16 with a BOM, otherwise a one-byte
 * code page. CSV and TXT exports from Excel, 1C and banks on a Cyrillic Windows are Windows-1251; read as UTF-8
 * every letter of them turns into "�". Returns { text, encoding }.
 */
export function decodeText(bytes) {
  const dec = (label, opts) => new TextDecoder(label, opts).decode(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { text: dec("utf-16le"), encoding: "UTF-16" };
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return { text: dec("utf-16be"), encoding: "UTF-16" };
  try { return { text: dec("utf-8", { fatal: true }), encoding: "UTF-8" }; } catch (_) { /* not UTF-8 */ }
  // A UTF-8 file with a few damaged bytes is still UTF-8: its valid multi-byte letters far outnumber the bad bytes.
  const loose = dec("utf-8");
  let bad = 0, multi = 0;
  for (let i = 0; i < loose.length; i++) { const c = loose.charCodeAt(i); if (c === 0xfffd) bad++; else if (c > 0x7f) multi++; }
  if (multi > bad * 4) return { text: loose, encoding: "UTF-8" };
  // Cyrillic words are runs of high bytes; in Western European text an accented letter sits alone next to ASCII letters.
  const letter = (b) => (b > 0x40 && b < 0x5b) || (b > 0x60 && b < 0x7b);
  let high = 0, western = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] < 0x80) continue;
    high++;
    if (!(bytes[i - 1] > 0x7f) && !(bytes[i + 1] > 0x7f) && (letter(bytes[i - 1]) || letter(bytes[i + 1]))) western++;
  }
  const cyrillic = western * 2 < high;
  return { text: dec(cyrillic ? "windows-1251" : "windows-1252"), encoding: cyrillic ? "Windows-1251" : "Windows-1252" };
}

export async function readTextInfo(file) {
  return decodeText(new Uint8Array(await file.arrayBuffer()));
}

/** The text of a file, decoded by `decodeText`. Use this instead of file.text() for anything a user drops in. */
export async function readText(file) {
  return (await readTextInfo(file)).text;
}

/** "encoding: Windows-1251" for a status line; nothing for plain UTF-8, which needs no mention. */
export const encodingNote = (encoding) => (encoding && encoding !== "UTF-8" ? t("encoding: {encoding}", { encoding }) : "");

/** Parse "1-3, 5, 8-10" into sorted unique 0-based indices within [0, total). */
export function parseRanges(text, total) {
  const out = new Set();
  const parts = String(text).split(/[,\s]+/).filter(Boolean);
  if (!parts.length) throw new Error(t("Enter at least one page or range, e.g. 1-3, 5"));
  for (const part of parts) {
    const m = part.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) throw new Error(t("Cannot understand \"{part}\". Use numbers and ranges like 1-3, 5", { part }));
    let a = Number(m[1]);
    let b = m[2] ? Number(m[2]) : a;
    if (a > b) [a, b] = [b, a];
    if (a < 1 || b > total) throw new Error(t("Page {page} is out of range (document has {pages})", { page: a > total ? a : b, pages: plural(total, "page") }));
    for (let p = a; p <= b; p++) out.add(p - 1);
  }
  return [...out].sort((x, y) => x - y);
}

export function field(labelText, input, hint) {
  return el("label", { class: "field" }, [
    el("span", { class: "field-label", text: labelText, "data-key": labelText }),
    input,
    hint ? el("span", { class: "field-hint", text: hint }) : null,
  ]);
}

export function select(options, value, attrs = {}) {
  const s = el("select", attrs);
  for (const [v, label] of options) s.append(el("option", { value: v, text: label, selected: v === value }));
  return s;
}

export function number(value, attrs = {}) {
  return el("input", { type: "number", value, ...attrs });
}

export function checkbox(labelText, checked = false, attrs = {}) {
  const input = el("input", { type: "checkbox", checked, ...attrs });
  return { input, label: el("label", { class: "check" }, [input, el("span", { text: labelText, "data-key": labelText })]) };
}
