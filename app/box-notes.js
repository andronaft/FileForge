// Notes that phones and cameras write into MP4, MOV, 3GP, HEIC and AVIF files: the place, the device, the time. All of
// these files are made of boxes (size, type, content). Only the headers of the big boxes are read, so the size of a video
// does not matter, and cleaning overwrites the notes where they are: picture and sound are not touched.

const text = (b) => new TextDecoder().decode(b);
const name4 = (b, i) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
const u16 = (b, i) => (b[i] << 8) | b[i + 1];
const u32 = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const u64 = (b, i) => u32(b, i) * 2 ** 32 + u32(b, i + 4);
const MAX_HEAD = 200 * 1024 ** 2; // no index of a real video is near this size

const FIRST = new Set(["ftyp", "moov", "mdat", "wide", "free", "skip", "pnot"]);
const STILL = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1", "avif", "avis"]);

/** "video", "heic" (HEIC, HEIF or AVIF) or null, from the first 32 bytes of a file. Audio (M4A, M4B) is not looked at. */
export function boxKind(b) {
  const type = b.length >= 12 ? name4(b, 4) : "";
  if (!FIRST.has(type) || (u32(b, 0) < 8 && u32(b, 0) !== 1 && u32(b, 0) !== 0)) return null;
  if (type !== "ftyp") return "video";
  const brand = name4(b, 8);
  return STILL.has(brand) ? "heic" : /^(M4A|M4B|M4P|F4A|crx)/.test(brand) ? null : "video";
}

/** The boxes in b[from, to): { type, at, body, end }. Stops at the first one that does not fit. */
function boxes(b, from = 0, to = b.length) {
  const out = [];
  for (let i = from; i + 8 <= to;) {
    let size = u32(b, i), head = 8;
    if (size === 1 && i + 16 <= to) { size = u64(b, i + 8); head = 16; } else if (size === 0) size = to - i;
    if (size < head || i + size > to) break;
    out.push({ type: name4(b, i + 4), at: i, body: i + head, end: i + size });
    i += size;
  }
  return out;
}

/** The same for a whole file, reading only the box headers: { type, at, body, end } with offsets in the file. */
async function topBoxes(blob) {
  const out = [];
  for (let i = 0; i + 8 <= blob.size && out.length < 100000;) {
    const h = new Uint8Array(await blob.slice(i, i + 32).arrayBuffer());
    let size = u32(h, 0), head = 8;
    if (size === 1 && h.length >= 16) { size = u64(h, 8); head = 16; } else if (size === 0) size = blob.size - i;
    if (size < head) break;
    out.push({ type: name4(h, 4), at: i, body: i + head, end: Math.min(i + size, blob.size), head: h });
    i += size;
  }
  return out;
}

/** "+48.8582+002.2945+035.000/" as "48.85820, 2.29450". Degrees may also come with minutes (DDMM.M) and seconds. */
export function iso6709(s) {
  const m = /^\s*([+-])(\d+)(\.\d+)?([+-])(\d+)(\.\d+)?/.exec(s);
  if (!m) return "";
  const deg = (sign, whole, part, wide) => {
    const d = whole.length <= wide ? +(whole + (part || "")) : whole.length <= wide + 2 ? +whole.slice(0, -2) + (+(whole.slice(-2) + (part || ""))) / 60
      : +whole.slice(0, -4) + +whole.slice(-4, -2) / 60 + (+(whole.slice(-2) + (part || ""))) / 3600;
    return sign === "-" ? -d : d;
  };
  const lat = deg(m[1], m[2], m[3], 2), lon = deg(m[4], m[5], m[6], 3);
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? `${lat.toFixed(5)}, ${lon.toFixed(5)}` : "";
}

// ---------- video ----------

const FIELD = {
  "©xyz": "place", "©mak": "make", "©mod": "model", "©swr": "software", "©too": "software", "©day": "date", "©nam": "title", "©ART": "author", "©aut": "author", "©cpy": "author", "©cmt": "comment", "©des": "comment", "©inf": "comment",
  auth: "author", cprt: "author", titl: "title", dscp: "comment", desc: "comment", manu: "make", modl: "model",
};
// Boxes in "udta" that a player uses: chapters, the kind of a track, where the window opens.
const USEFUL = new Set(["chpl", "tagc", "tsel", "kind", "hnti", "hinf", "WLOC", "LOOP", "SelO", "AllF", "free", "skip"]);
// Tracks that a phone, drone or action camera adds next to the picture, by the format in their sample table.
const SENSOR = new Set(["gpmd", "camm", "mebx", "djmd", "dbgi", "rtmd"]);
const EPOCH_1904 = 2082844800;

const keyField = (key) => {
  const k = key.toLowerCase();
  return /location.*iso6709|\.location$/.test(k) ? "place" : /location/.test(k) ? "" : /(make|manufacturer)$/.test(k) ? "make" : /model$/.test(k) ? "model" : /software|android\.version|encoder$/.test(k) ? "software"
    : /creationdate|creation_time/.test(k) ? "date" : /title|displayname/.test(k) ? "title" : /author|artist|copyright|owner/.test(k) ? "author" : /comment|description/.test(k) ? "comment" : "other";
};

/** What the index of a video says, and where: { notes: { field: [text] }, others: [name], sensor: [format], patches: [[at, bytes]] }. */
function readMoov(b) {
  const notes = {}, others = new Set(), sensor = [], patches = [];
  const say = (field, value, name) => {
    value = value.replace(/\0+$/, "").trim();
    if (field === "place") value = iso6709(value) || value;
    if (!value || field === "") return;
    if (field === "other") others.add(name); else (notes[field] ||= new Set()).add(value);
  };
  /** Turns a box into free space of the same size. */
  const wipe = (x) => { const z = new Uint8Array(x.end - x.at - 4); z.set([0x66, 0x72, 0x65, 0x65]); if (x.body - x.at === 16) z.set(b.subarray(x.at + 8, x.at + 16), 4); patches.push([x.at + 4, z]); };

  const values = (list, keys) => { // "ilst": one box per note, with the text in "data" boxes
    for (const x of boxes(b, list.body, list.end)) {
      const key = keys?.[u32(b, x.at + 4) - 1] ?? x.type;
      const data = boxes(b, x.body, x.end).filter((d) => d.type === "data" && d.end - d.body >= 8)[0];
      const isText = data && u32(b, data.body) === 1, field = keys ? keyField(key) : FIELD[x.type] || "other";
      if (isText) say(field, text(b.subarray(data.body + 8, data.end)), key); else others.add(key);
    }
  };
  const meta = (x) => {
    // ISO files put 4 bytes of version before the boxes, QuickTime does not
    let kids = boxes(b, x.body, x.end);
    if (!kids.some((k) => k.type === "hdlr")) kids = boxes(b, x.body + 4, x.end);
    const keys = kids.find((k) => k.type === "keys"), list = kids.find((k) => k.type === "ilst");
    let named = null;
    if (keys) { named = []; for (let i = keys.body + 8; i + 8 <= keys.end;) { const n = u32(b, i); if (n < 8 || i + n > keys.end) break; named.push(text(b.subarray(i + 8, i + n))); i += n; } }
    if (list) values(list, named);
    if (kids.some((k) => k.type !== "hdlr" && k.type !== "free")) { if (!list) others.add("meta"); wipe(x); }
  };
  const udta = (x, inTrack) => {
    for (const k of boxes(b, x.body, x.end)) {
      if (USEFUL.has(k.type) || (inTrack && k.type === "name")) continue;
      if (k.type === "meta") { meta(k); continue; }
      const field = FIELD[k.type];
      if (k.type === "loci" && k.end - k.body > 18) {
        const at = b.indexOf(0, k.body + 6) + 2; // version and flags, language, a name that ends with a zero, the role
        if (at > 1 && at + 8 <= k.end) say("place", `${((u32(b, at + 4) | 0) / 65536).toFixed(5)}, ${((u32(b, at) | 0) / 65536).toFixed(5)}`);
      } else if (field && k.type[0] === "©" && k.end - k.body > 4) say(field, text(b.subarray(k.body + 4, Math.min(k.end, k.body + 4 + u16(b, k.body)))));
      else if (field && k.end - k.body > 6) say(field, text(b.subarray(k.body + 6, k.end)));
      else if (k.end > k.body) others.add(k.type);
      wipe(k);
    }
  };
  /** Creation and change time in the header of the video, a track or its media: seconds since 1904. */
  const times = (x) => {
    const wide = b[x.body] === 1, at = x.body + 4, n = wide ? 16 : 8;
    if (at + n > x.end || b.subarray(at, at + n).every((v) => !v)) return;
    const made = wide ? u64(b, at) : u32(b, at);
    if (made > EPOCH_1904 && !notes.date) say("date", new Date((made - EPOCH_1904) * 1000).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC"));
    patches.push([at, new Uint8Array(n)]);
  };

  const [moov] = boxes(b);
  if (!moov) throw new Error("the video has no index: it may be cut off");
  const kids = boxes(b, moov.body, moov.end), find = (x, type) => x && boxes(b, x.body, x.end).find((k) => k.type === type);
  for (const x of kids) if (x.type === "udta") udta(x); else if (x.type === "meta") meta(x);
  for (const x of kids) if (x.type === "mvhd") times(x);
  for (const x of kids) {
    if (x.type !== "trak") continue;
    const mdia = find(x, "mdia"), stsd = find(find(find(mdia, "minf"), "stbl"), "stsd"), format = stsd && stsd.end - stsd.body >= 16 ? name4(b, stsd.body + 12) : "";
    if (SENSOR.has(format)) sensor.push(format);
    for (const k of boxes(b, x.body, x.end)) if (k.type === "udta") udta(k, true); else if (k.type === "meta") meta(k); else if (k.type === "tkhd") times(k);
    const mdhd = find(mdia, "mdhd");
    if (mdhd) times(mdhd);
  }
  return { notes: Object.fromEntries(Object.entries(notes).map(([k, v]) => [k, [...v]])), others: [...others], sensor, patches };
}

const XMP_UUID = "be7acfcb97a942e89c71999491e3afac";

/** The notes in a video: what readMoov returns, with the patches at offsets of the file. Throws when it has no index. */
export async function readVideo(blob) {
  const top = await topBoxes(blob), index = top.find((x) => x.type === "moov");
  if (!index) throw new Error("the video has no index: it may be cut off");
  if (index.end - index.at > MAX_HEAD) throw new Error("the index of the video is too big to read");
  const r = readMoov(new Uint8Array(await blob.slice(index.at, index.end).arrayBuffer()));
  for (const p of r.patches) p[0] += index.at;
  for (const x of top) {
    const uuid = x.type === "uuid" ? [...x.head.subarray(x.body - x.at, x.body - x.at + 16)].map((v) => v.toString(16).padStart(2, "0")).join("") : "";
    if (uuid !== XMP_UUID || x.end - x.at > MAX_HEAD) continue;
    r.xmp = text(new Uint8Array(await blob.slice(x.body + 16, x.end).arrayBuffer()));
    const z = new Uint8Array(x.end - x.at - 4); z.set([0x66, 0x72, 0x65, 0x65]);
    if (x.body - x.at === 16) z.set(x.head.subarray(8, 16), 4);
    r.patches.push([x.at + 4, z]);
  }
  return r;
}

// ---------- HEIC, HEIF, AVIF ----------

/** { exif: TIFF bytes or null, xmp: text or "", patches, elsewhere } for a picture. `elsewhere`: a note that is there but cannot be reached. */
export async function readHeic(blob) {
  const metaBox = (await topBoxes(blob)).find((x) => x.type === "meta");
  if (!metaBox || metaBox.end - metaBox.at > MAX_HEAD) throw new Error("the picture has no index: it may be cut off");
  const b = new Uint8Array(await blob.slice(metaBox.at, metaBox.end).arrayBuffer()), kids = boxes(b, metaBox.body - metaBox.at + 4);
  const iinf = kids.find((x) => x.type === "iinf"), iloc = kids.find((x) => x.type === "iloc"), wanted = new Map();
  if (iinf) for (const x of boxes(b, iinf.body + (b[iinf.body] ? 8 : 6), iinf.end)) {
    const v = b[x.body];
    if (x.type !== "infe" || v < 2) continue;
    const id = v === 2 ? u16(b, x.body + 4) : u32(b, x.body + 4), at = x.body + (v === 2 ? 8 : 10), type = name4(b, at);
    if (type === "Exif") wanted.set(id, "exif");
    else if (type === "mime" && text(b.subarray(at + 4, x.end)).includes("application/rdf+xml")) wanted.set(id, "xmp");
  }
  const out = { exif: null, xmp: "", patches: [], elsewhere: false }, parts = new Map();
  if (iloc && wanted.size) {
    const v = b[iloc.body];
    let i = iloc.body + 4;
    const sizes = [b[i] >> 4, b[i] & 15, b[i + 1] >> 4, v ? b[i + 1] & 15 : 0], [offSize, lenSize, baseSize, idxSize] = sizes;
    const num = (n) => { const r = n === 8 ? u64(b, i) : n === 4 ? u32(b, i) : n === 2 ? u16(b, i) : 0; i += n; return r; };
    i += 2;
    for (let left = num(v < 2 ? 2 : 4); left > 0 && i < iloc.end; left--) {
      const id = num(v < 2 ? 2 : 4), how = v ? num(2) & 15 : 0;
      const source = num(2), base = num(baseSize), list = [];
      for (let n = num(2); n > 0 && i < iloc.end; n--) { num(idxSize); const off = num(offSize); list.push([base + off, num(lenSize)]); }
      if (!wanted.has(id)) continue;
      if (how === 0 && source === 0 && list.every(([at, len]) => len > 0 && at + len <= blob.size)) parts.set(id, list); else out.elsewhere = true;
    }
  }
  for (const [id, kind] of wanted) {
    const list = parts.get(id);
    if (!list) { out.elsewhere = true; continue; }
    const got = new Uint8Array(await new Blob(list.map(([at, len]) => blob.slice(at, at + len))).arrayBuffer());
    if (got.every((x) => x === 0) || (kind === "exif" && isBlankExif(got)) || (kind === "xmp" && !text(got).trim())) continue;
    const clean = new Uint8Array(got.length);
    if (kind === "exif") {
      const at = 4 + u32(got, 0); // the block starts with the distance to its TIFF header
      out.exif = at + 8 < got.length ? got.subarray(at) : got.subarray(4);
      clean.set(BLANK_EXIF.subarray(0, got.length));
    } else { out.xmp = text(got); clean.fill(0x20); }
    let from = 0;
    for (const [at, len] of list) { out.patches.push([at, clean.subarray(from, from + len)]); from += len; }
  }
  return out;
}

const BLANK_EXIF = new Uint8Array([0, 0, 0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0]); // a TIFF with no entries
const isBlankExif = (b) => BLANK_EXIF.every((v, i) => i >= b.length || b[i] === v) && b.subarray(BLANK_EXIF.length).every((v) => v === 0);

/** The parts of a new Blob: `blob` with the patches ([offset, bytes]) laid over it. */
export function patched(blob, patches) {
  const parts = [];
  let at = 0;
  for (const [from, bytes] of [...patches].sort((a, b) => a[0] - b[0])) {
    if (from < at) throw new Error("overlapping notes"); // cannot happen in a sound file
    parts.push(blob.slice(at, from), bytes);
    at = from + bytes.length;
  }
  parts.push(blob.slice(at));
  return parts;
}
