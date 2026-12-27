// Makes the TrueType fonts inside a PDF smaller: shapes of letters the document never shows are emptied.
// Glyph numbers stay the same, so nothing else in the PDF has to change. When something looks unusual, the functions
// return null and the font stays as it is. No DOM and no libraries, so the tests can run it in Node.

const LATIN1 = new TextDecoder("latin1");
const WHITE = new Set([0, 9, 10, 12, 13, 32]);

/** Every string shown (or just present) in a content stream, as byte arrays; null when the stream does not parse. */
export function stringsIn(bytes) {
  const out = [];
  let i = 0, dicts = 0;
  const n = bytes.length;
  while (i < n) {
    const c = bytes[i];
    if (c === 0x25) { while (i < n && bytes[i] !== 10 && bytes[i] !== 13) i++; continue; } // % comment
    if (c === 0x28) { // ( literal string )
      const s = [];
      let depth = 1;
      i++;
      while (i < n && depth) {
        let b = bytes[i++];
        if (b === 0x28) depth++;
        else if (b === 0x29) { if (!--depth) break; }
        else if (b === 0x5c) {
          b = bytes[i++];
          if (b >= 0x30 && b <= 0x37) {
            let v = b - 0x30;
            for (let k = 0; k < 2 && bytes[i] >= 0x30 && bytes[i] <= 0x37; k++) v = v * 8 + bytes[i++] - 0x30;
            b = v & 255;
          } else if (b === 13) { if (bytes[i] === 10) i++; continue; }
          else if (b === 10) continue;
          else b = { 0x6e: 10, 0x72: 13, 0x74: 9, 0x62: 8, 0x66: 12 }[b] ?? b;
        } else if (b === 13) { if (bytes[i] === 10) i++; b = 10; }
        s.push(b);
      }
      if (depth) return null;
      out.push(Uint8Array.from(s));
      continue;
    }
    if (c === 0x3c) { // << or <hex>
      if (bytes[i + 1] === 0x3c) { dicts++; i += 2; continue; }
      const end = bytes.indexOf(0x3e, i);
      if (end < 0) return null;
      let hex = LATIN1.decode(bytes.subarray(i + 1, end)).replace(/[\0\s]/g, "");
      if (/[^0-9a-f]/i.test(hex)) return null;
      if (hex.length % 2) hex += "0";
      out.push(Uint8Array.from({ length: hex.length / 2 }, (_, k) => parseInt(hex.substr(2 * k, 2), 16)));
      i = end + 1;
      continue;
    }
    if (c === 0x3e) { if (bytes[i + 1] !== 0x3e || --dicts < 0) return null; i += 2; continue; }
    // inline picture: BI … ID <binary> EI
    if (c === 0x49 && bytes[i + 1] === 0x44 && WHITE.has(bytes[i + 2]) && (!i || WHITE.has(bytes[i - 1]) || bytes[i - 1] === 0x3e)) {
      let k = i + 3;
      // a picture written as text may hold anything, "EI" too, but it says itself where it ends
      const kind = /\/(A85|AHx|ASCII85Decode|ASCIIHexDecode)\b/.exec(LATIN1.decode(bytes.subarray(Math.max(0, i - 400), i)).split(/\bBI\b/).pop());
      if (kind) {
        do k = bytes.indexOf(0x3e, k) + 1; while (k && /85/.test(kind[1]) && bytes[k - 2] !== 0x7e); // ~> or >
        if (!k) return null;
      }
      for (; k < n; k++) {
        if (bytes[k] !== 0x45 || bytes[k + 1] !== 0x49 || !(k + 2 >= n || WHITE.has(bytes[k + 2]))) continue;
        // the real end is followed by readable commands; a string after them may hold any bytes, so look only up to it
        const after = bytes.subarray(k + 2, k + 34), string = after.indexOf(0x28);
        if (!(string < 0 ? after : after.subarray(0, string)).every((b) => WHITE.has(b) && b || (b > 31 && b < 127))) continue;
        if (string >= 0 && string < 6) return null; // too little to tell
        if (WHITE.has(bytes[k - 1]) || bytes[k - 1] === 0x3e) break;
        if (string < 0) return null; // looks like the end, but without the space before it
      }
      if (k >= n) return null;
      i = k + 2;
      continue;
    }
    i++;
  }
  return dicts ? null : out;
}

function tablesOf(font) {
  const v = new DataView(font.buffer, font.byteOffset, font.byteLength);
  if (![0x00010000, 0x74727565].includes(v.getUint32(0))) return null; // TrueType outlines only
  const tables = new Map();
  for (let i = 0, n = v.getUint16(4); i < n; i++) {
    const at = 12 + 16 * i, off = v.getUint32(at + 8), len = v.getUint32(at + 12);
    if (off + len > font.length) return null;
    tables.set(LATIN1.decode(font.subarray(at, at + 4)), font.subarray(off, off + len));
  }
  return tables;
}
const view = (t) => new DataView(t.buffer, t.byteOffset, t.byteLength);

// The same byte means different letters in different encodings, so all of the usual readings are kept, together with the
// signs where Adobe's encodings differ from both: quotes, dashes, accents, ligatures, ¤ (which the browser reads as € in
// Mac files), and signs that exist twice in Unicode (µ, Ω, ∆, ·).
const READINGS = ["windows-1252", "macintosh"].map((name) => new TextDecoder(name).decode(Uint8Array.from({ length: 256 }, (_, i) => i)));
const ALWAYS = [[0x20, 0x20], [0x27, 0x27], [0x2d, 0x2d], [0x60, 0x60], [0xa4, 0xa4], [0xaf, 0xaf], [0xb5, 0xb7], [0x394, 0x394], [0x3a9, 0x3a9], [0x3bc, 0x3bc],
  [0x2126, 0x2126], [0x2206, 0x2206], [0x2212, 0x221a], [0x131, 0x131], [0x141, 0x142], [0x152, 0x153], [0x192, 0x192], [0x2c6, 0x2dd], [0x2010, 0x2044], [0xfb00, 0xfb06]];

const MAC_CODE = new Map([...READINGS[1]].map((letter, code) => [letter.charCodeAt(0), code]));

/**
 * Glyphs that `bytes` (a set of codes) can lead to in a simple, one byte per letter font, whatever its encoding; null
 * if unsure. `mac`: the PDF says that the codes are Mac ones. When the font's tables lack one of the letters, a viewer
 * looks for it by the glyph's name, so then every named glyph that no table leads to is kept as well.
 */
export function simpleGlyphs(font, bytes, mac = false) {
  const tables = tablesOf(font), cmap = tables?.get("cmap");
  if (!cmap) return null;
  const v = view(cmap), out = new Set(), letters = new Set();
  const mapped = new Set(), found = new Set(); // glyphs some code leads to; letters (as Unicode) that have one
  for (const b of bytes) {
    for (const base of [0, 0xf000, 0xf100, 0xf200]) letters.add(base + b);
    for (const reading of READINGS) letters.add(reading.charCodeAt(b));
  }
  for (const [a, b] of ALWAYS) for (let c = a; c <= b; c++) letters.add(c);
  // A Mac table has the letters under Mac codes, also when the PDF uses Windows ones: é is E9 there and 8E here.
  const macCodes = new Set([...bytes, ...[...letters].map((c) => MAC_CODE.get(c)).filter((c) => c !== undefined)]);
  for (let i = 0, n = v.getUint16(2); i < n; i++) {
    const at = v.getUint32(8 + 8 * i), format = v.getUint16(at), isMac = v.getUint16(4 + 8 * i) === 1;
    const take = (c, g) => {
      if (!g) return;
      mapped.add(g);
      if ((isMac ? macCodes : letters).has(c)) { out.add(g); found.add(isMac ? READINGS[1].charCodeAt(c) : c); }
    };
    if (format === 0) for (let c = 0; c < 256; c++) take(c, cmap[at + 6 + c]);
    else if (format === 6) {
      const first = v.getUint16(at + 6), count = v.getUint16(at + 8);
      for (let k = 0; k < count; k++) take(first + k, v.getUint16(at + 10 + 2 * k));
    } else if (format === 4) {
      const seg = v.getUint16(at + 6);
      for (let s = 0; s < seg; s += 2) {
        const end = v.getUint16(at + 14 + s), start = v.getUint16(at + 16 + seg + s);
        const delta = v.getUint16(at + 16 + 2 * seg + s), slot = at + 16 + 3 * seg + s, range = v.getUint16(slot);
        for (let c = start; c <= end && c < 0xffff; c++) {
          let g = c;
          if (range) {
            const p = slot + range + 2 * (c - start);
            if (p + 2 > cmap.length) return null;
            g = v.getUint16(p);
            if (!g) continue;
          }
          take(c, (g + delta) & 0xffff);
        }
      }
    } else if (format === 12) {
      for (let k = 0, m = v.getUint32(at + 12); k < m; k++) {
        const p = at + 16 + 12 * k, start = v.getUint32(p), end = Math.min(v.getUint32(p + 4), 0xffff), g = v.getUint32(p + 8);
        for (let c = start; c <= end; c++) take(c, g + c - start);
      }
    } else return null;
  }
  const lacks = [...bytes].some((b) => {
    const letter = READINGS[mac ? 1 : 0].charCodeAt(b);
    return letter > 0xa0 && letter !== 0xad && !found.has(letter) && ![0xf000, 0xf100, 0xf200].some((base) => found.has(base + b));
  });
  const post = tables.get("post"), names = post?.length >= 32 ? view(post).getUint32(0) : 0;
  if (lacks && names !== 0x00030000) {
    const count = tables.has("maxp") ? view(tables.get("maxp")).getUint16(4) : 0;
    for (let g = 0; g < count; g++) if (!mapped.has(g)) out.add(g);
  }
  return out;
}

// Tables for typesetting and signatures: a PDF viewer places the letters itself and never reads them.
const UNUSED = new Set(["GSUB", "GPOS", "GDEF", "BASE", "JSTF", "DSIG", "kern", "LTSH", "VDMX", "hdmx", "EBDT", "EBLC", "EBSC", "PCLT", "meta", "morx", "mort", "feat", "prop", "just", "Zapf"]);

/** The font with only the shapes in `keep` (a set of glyph numbers) and their parts; null when it is not plain TrueType. */
export function subsetGlyphs(font, keep) {
  const tables = tablesOf(font);
  if (!tables || ["glyf", "loca", "head", "maxp"].some((t) => !tables.has(t)) || tables.has("gvar")) return null;
  const head = view(tables.get("head")), glyf = tables.get("glyf"), loca = tables.get("loca"), lv = view(loca);
  const long = head.getInt16(50) === 1, count = view(tables.get("maxp")).getUint16(4);
  if (loca.length < (count + 1) * (long ? 4 : 2)) return null;
  const offset = (g) => (long ? lv.getUint32(4 * g) : 2 * lv.getUint16(2 * g));
  const shape = (g) => {
    const a = offset(g), b = offset(g + 1);
    return a <= b && b <= glyf.length ? glyf.subarray(a, b) : null;
  };
  const used = new Set([0, 1, 2, 3].filter((g) => g < count)); // .notdef, null, return and space by custom
  const queue = [...used, ...keep];
  for (const g of queue) {
    if (g >= count) continue;
    used.add(g);
    const data = shape(g);
    if (!data) return null;
    if (data.length < 10 || view(data).getInt16(0) >= 0) continue;
    for (let p = 10, more = true; more;) { // a letter made of other glyphs, such as é
      if (p + 4 > data.length) return null;
      const flags = view(data).getUint16(p), part = view(data).getUint16(p + 2);
      if (!used.has(part)) { used.add(part); queue.push(part); }
      p += 4 + (flags & 1 ? 4 : 2) + (flags & 8 ? 2 : flags & 0x40 ? 4 : flags & 0x80 ? 8 : 0);
      more = !!(flags & 0x20);
    }
  }
  const parts = [], index = new Uint8Array((count + 1) * (long ? 4 : 2)), iv = view(index);
  let size = 0;
  for (let g = 0; g <= count; g++) {
    if (long) iv.setUint32(4 * g, size); else iv.setUint16(2 * g, size / 2);
    if (g === count || !used.has(g)) continue;
    const data = shape(g);
    if (!data) return null;
    parts.push([size, data]);
    size += (data.length + 3) & ~3;
  }
  if (!long && size > 0x1fffe) return null;
  const shapes = new Uint8Array(Math.max(size, 4));
  for (const [at, data] of parts) shapes.set(data, at);
  tables.set("glyf", shapes);
  tables.set("loca", index);
  const names = [...tables.keys()].filter((t) => !UNUSED.has(t)).sort();
  let at = 12 + 16 * names.length;
  const total = names.reduce((sum, t) => sum + ((tables.get(t).length + 3) & ~3), at);
  const out = new Uint8Array(total), ov = view(out);
  const power = Math.floor(Math.log2(names.length));
  out.set(font.subarray(0, 4));
  ov.setUint16(4, names.length); ov.setUint16(6, 16 << power); ov.setUint16(8, power); ov.setUint16(10, 16 * names.length - (16 << power));
  names.forEach((t, i) => {
    const data = tables.get(t), dir = 12 + 16 * i;
    out.set(data, at);
    let sum = 0;
    for (let p = at; p < at + ((data.length + 3) & ~3); p += 4) sum = (sum + ov.getUint32(p)) >>> 0;
    for (let k = 0; k < 4; k++) out[dir + k] = t.charCodeAt(k);
    ov.setUint32(dir + 4, sum); ov.setUint32(dir + 8, at); ov.setUint32(dir + 12, data.length);
    at += (data.length + 3) & ~3;
  });
  return out;
}
