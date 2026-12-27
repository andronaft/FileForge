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
// Boxes that belong at the top of these files. Anything else there was added by a camera or a program for itself.
const TOP = new Set([...FIRST, "moof", "mfra", "sidx", "ssix", "styp", "prft", "pdin", "emsg", "meta", "uuid", "mpvd"]);
const STILL = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1", "avif", "avis"]);

/** "video", "heic" (HEIC, HEIF or AVIF) or null, from the first 32 bytes of a file. Audio (M4A, M4B) is not looked at. */
export function boxKind(b) {
  const type = b.length >= 12 ? name4(b, 4) : "";
  if (!FIRST.has(type) || (u32(b, 0) < 8 && u32(b, 0) !== 1 && u32(b, 0) !== 0)) return null;
  if (type !== "ftyp") return "video";
  const brand = name4(b, 8);
  return STILL.has(brand) ? "heic" : /^(M4A|M4B|M4P|F4A|crx)/.test(brand) ? null : "video";
}

const FREE = [0x66, 0x72, 0x65, 0x65]; // "free"
const blank = (b) => b.every((x) => x === 0);
/** What goes over a box from its type on to turn it into empty space of the same size. */
function freed(x, head) {
  const z = new Uint8Array(x.end - x.at - 4);
  z.set(FREE);
  if (x.body - x.at === 16) z.set(head.subarray(8, 16), 4); // the long form keeps its size after the type
  return z;
}

/** The boxes in b[from, to): { type, at, body, end }. Stops at the first one that does not fit; `rest` is where. */
function boxes(b, from = 0, to = b.length) {
  const out = [];
  out.rest = to;
  for (let i = from; i < to;) {
    out.rest = i;
    if (i + 8 > to) break;
    let size = u32(b, i), head = 8;
    if (size === 1 && i + 16 <= to) { size = u64(b, i + 8); head = 16; } else if (size === 0) size = to - i;
    if (size < head || i + size > to) break;
    out.push({ type: name4(b, i + 4), at: i, body: i + head, end: i + size });
    i += size;
    out.rest = i;
  }
  return out;
}

/** The same for a whole file, reading only the box headers: { type, at, body, end } with offsets in the file. */
async function topBoxes(blob) {
  const out = [];
  let i = 0;
  while (i + 8 <= blob.size && out.length < 1000000) {
    const h = new Uint8Array(await blob.slice(i, i + 32).arrayBuffer());
    let size = u32(h, 0), head = 8;
    if (size === 1 && h.length >= 16) { size = u64(h, 8); head = 16; } else if (size === 0) size = blob.size - i;
    const type = name4(h, 4);
    if (size < head || (!TOP.has(type) && (i + size > blob.size || !/^[ -~]{4}$/.test(type)))) break; // not a box: something added after the end
    out.push({ type, at: i, body: i + head, end: Math.min(i + size, blob.size), head: h });
    i += size;
  }
  out.rest = Math.min(i, blob.size);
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
// Boxes in "udta" that a player uses: chapters, the kind of a track, loudness, where the window opens.
const USEFUL = new Set(["chpl", "tagc", "tsel", "kind", "hnti", "hinf", "WLOC", "LOOP", "SelO", "AllF", "ludt"]);
// Notes that say how to play a video: slow motion, all frames. They stay.
const PLAYBACK = /^com\.(android\.capture\.fps|apple\.quicktime\.full-frame-rate-playback-intent)$/;
// Tracks that a phone, drone or action camera adds next to the picture have the handler "meta"; these formats are such
// whatever the handler says.
const SENSOR = new Set(["gpmd", "camm", "mebx", "djmd", "dbgi", "rtmd", "mett", "metx", "urim"]);
const TEXT_TRACK = new Set(["text", "sbtl", "subt"]); // subtitles, and the route in videos of some drones
const EPOCH_1904 = 2082844800;

const keyField = (key) => {
  const k = key.toLowerCase();
  return /location.*iso6709|\.location$/.test(k) ? "place" : /location\.(name|note)/.test(k) ? "place" : /(make|manufacturer)$/.test(k) ? "make" : /model$/.test(k) ? "model" : /software|android\.version|encoder$/.test(k) ? "software"
    : /creationdate|creation_time/.test(k) ? "date" : /title|displayname/.test(k) ? "title" : /author|artist|copyright|owner/.test(k) ? "author" : /comment|description/.test(k) ? "comment" : "other";
};

/** What the index of a video says, and where: { notes: { field: [text] }, others: [name], sensor: [format],
 *  texts: [format], left: [name of a box that stays], xmp, patches: [[at, bytes]] }. `b` is a whole "moov" or "moof". */
function readMoov(b) {
  const notes = {}, others = new Set(), sensor = [], texts = [], left = new Set(), patches = [];
  let xmp = "", changed = 0;
  const say = (field, value, name) => {
    value = value.replace(/\0+$/, "").trim();
    if (field === "place") value = iso6709(value) || value;
    if (!value) return;
    if (field === "other") others.add(name); else (notes[field] ||= new Set()).add(value);
  };
  const wipe = (x) => patches.push([x.at + 4, freed(x, b.subarray(x.at))]);
  /** The boxes inside x. Old notes in its empty space are zeroed, and bytes that are not boxes are reported. */
  const inside = (x, from = x.body) => {
    const list = boxes(b, from, x.end);
    for (const k of list) if ((k.type === "free" || k.type === "skip") && !blank(b.subarray(k.body, k.end))) { others.add(k.type); patches.push([k.body, new Uint8Array(k.end - k.body)]); }
    if (!blank(b.subarray(list.rest, x.end))) left.add(x.type);
    return list;
  };

  const values = (list, keys) => { // "ilst": one box per note, with the text in "data" boxes
    for (const x of boxes(b, list.body, list.end)) {
      const key = keys?.[u32(b, x.at + 4) - 1] ?? x.type;
      if (PLAYBACK.test(key) || x.type === "free") continue;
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
    const items = named && list ? boxes(b, list.body, list.end) : [], stays = (k) => PLAYBACK.test(named[u32(b, k.at + 4) - 1] ?? "");
    if (items.some(stays)) { // the other notes go one by one
      for (const k of items) if (k.type !== "free" && !stays(k)) wipe(k);
      for (const k of kids) if (!["hdlr", "keys", "ilst", "free"].includes(k.type)) { others.add(k.type); wipe(k); }
      return;
    }
    if (kids.some((k) => k.type !== "hdlr" && (k.type !== "free" || !blank(b.subarray(k.body, k.end)))) || !kids.length && !blank(b.subarray(x.body, x.end))) { if (!list) others.add("meta"); wipe(x); }
  };
  const udta = (x, inTrack) => {
    for (const k of inside(x)) {
      if (USEFUL.has(k.type) || k.type === "free" || k.type === "skip" || (inTrack && k.type === "name")) continue;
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
    const read = (i) => (wide ? u64(b, i) : u32(b, i)), made = read(at) || read(at + n / 2);
    const unix = made > EPOCH_1904 ? made - EPOCH_1904 : made; // some programs count from 1970
    changed++;
    if (unix > 0 && unix < 1e11 && !notes.date) say("date", new Date(unix * 1000).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC"));
    patches.push([at, new Uint8Array(n)]);
  };
  const special = (x) => { // "uuid": XMP and Content Credentials go, the rest is unknown
    const id = uuidOf(b.subarray(x.body, x.body + 16));
    if (id === SPHERE_UUID) return;
    if (id === XMP_UUID) xmp += text(b.subarray(x.body + 16, x.end)); else if (id === C2PA_UUID) others.add("Content Credentials"); else { left.add("uuid"); return; }
    wipe(x);
  };

  const [moov] = boxes(b);
  if (!moov) throw new Error("the video has no index: it may be cut off");
  const kids = inside(moov), child = (x, type) => x && boxes(b, x.body, x.end).find((k) => k.type === type);
  for (const x of kids) if (x.type === "udta") udta(x); else if (x.type === "meta") meta(x); else if (x.type === "uuid") special(x);
  for (const x of kids) if (x.type === "mvhd") times(x);
  const tracks = kids.filter((x) => x.type === "trak" || x.type === "traf"), chapters = new Set();
  for (const x of tracks) {
    const chap = child(child(x, "tref"), "chap");
    if (chap) for (let i = chap.body; i + 4 <= chap.end; i += 4) chapters.add(u32(b, i));
  }
  for (const x of tracks) {
    let id = 0;
    for (const k of inside(x)) {
      if (k.type === "udta") udta(k, true); else if (k.type === "meta") meta(k); else if (k.type === "uuid") special(k);
      else if (k.type === "tkhd") { id = u32(b, k.body + (b[k.body] === 1 ? 20 : 12)); times(k); }
    }
    const mdia = child(x, "mdia");
    if (!mdia) continue;
    let handler = "", minf = null;
    for (const k of inside(mdia)) {
      if (k.type === "mdhd") times(k); else if (k.type === "udta") udta(k, true); else if (k.type === "meta") meta(k);
      else if (k.type === "hdlr" && k.end - k.body >= 12) handler = name4(b, k.body + 8); else if (k.type === "minf") minf = k;
    }
    if (minf) for (const k of inside(minf)) if (k.type === "udta") udta(k, true); else if (k.type === "meta") meta(k);
    const stsd = child(child(minf, "stbl"), "stsd"), format = stsd && stsd.end - stsd.body >= 16 ? name4(b, stsd.body + 12) : "";
    if (handler === "meta" || SENSOR.has(format)) sensor.push(format || handler);
    else if (TEXT_TRACK.has(handler) && !chapters.has(id)) texts.push(format || handler);
  }
  if (patches.length > changed && !others.size && !xmp && Object.keys(notes).every((k) => k === "date")) others.add("udta");
  if (changed && !notes.date) others.add("times");
  return { notes: Object.fromEntries(Object.entries(notes).map(([k, v]) => [k, [...v]])), others: [...others], sensor, texts, left: [...left], xmp, patches };
}

const XMP_UUID = "be7acfcb97a942e89c71999491e3afac", C2PA_UUID = "d8fec3d61b0e483c92975828877ec481";
const SPHERE_UUID = "ffcc8263f8554a938814587a02521fdd"; // says that a video is a 360° one
const uuidOf = (b) => [...b].map((v) => v.toString(16).padStart(2, "0")).join("");

/** Where the pictures and the sound of a video start, by its index: a list of offsets in the file. `b` is a whole "moov". */
function chunkOffsets(b) {
  const out = [];
  const walk = (from, to) => {
    for (const x of boxes(b, from, to)) {
      if (["moov", "trak", "mdia", "minf", "stbl"].includes(x.type)) walk(x.body, x.end);
      else if (x.type === "stco") for (let i = x.body + 8; i + 4 <= x.end; i += 4) out.push(u32(b, i));
      else if (x.type === "co64") for (let i = x.body + 8; i + 8 <= x.end; i += 8) out.push(u64(b, i));
    }
  };
  walk(0, b.length);
  return out;
}

/** All that readMoov finds in the boxes of a file, with the patches at offsets of the file, and what lies between them. */
async function scan(blob, top, still) {
  const r = { notes: {}, others: [], sensor: [], texts: [], left: [], xmp: "", patches: [] };
  const add = (list, more) => { for (const v of more) if (!list.includes(v)) list.push(v); };
  const merge = (x, shift) => {
    for (const [k, v] of Object.entries(x.notes)) add(r.notes[k] ||= [], v);
    for (const k of ["others", "sensor", "texts", "left"]) add(r[k], x[k]);
    r.xmp += x.xmp;
    for (const [at, bytes] of x.patches) r.patches.push([at + shift, bytes]);
  };
  const read = async (from, to) => new Uint8Array(await blob.slice(from, to).arrayBuffer());
  let starts = null;
  for (const x of top) {
    const size = x.end - x.at;
    if (!TOP.has(x.type)) { add(r.left, [x.type]); continue; }
    if (!["moov", "moof", "uuid", "meta", "free", "skip", "mpvd"].includes(x.type) || (x.type === "meta" && still)) continue;
    if (size > MAX_HEAD) { if (x.type === "moov") throw new Error("the index of the video is too big to read"); add(r.left, [x.type]); continue; }
    if (x.type === "mpvd") { // the video of a motion photo: a whole file in a box
      const inner = blob.slice(x.body, x.end);
      try { merge(await scan(inner, await topBoxes(inner)), x.body); } catch { add(r.left, [x.type]); }
    } else if (x.type === "moov" || x.type === "moof") merge(readMoov(await read(x.at, x.end)), x.at);
    else if (x.type === "free" || x.type === "skip") {
      const b = await read(x.body, x.end);
      if (blank(b)) continue;
      if (!starts) { starts = []; for (const m of top) if (m.type === "moov" && m.end - m.at <= MAX_HEAD) starts = starts.concat(chunkOffsets(await read(m.at, m.end))); }
      if (starts.some((at) => at >= x.body && at < x.end)) add(r.left, [x.type]); // called empty, but the video is in it
      else { add(r.others, [x.type]); r.patches.push([x.body, new Uint8Array(b.length)]); }
    } else if (x.type === "meta") { add(r.others, ["meta"]); r.patches.push([x.at + 4, freed(x, x.head)]); } // the XML of Sony cameras
    else {
      const id = uuidOf(x.head.subarray(x.body - x.at, x.body - x.at + 16));
      if (id === XMP_UUID) r.xmp += text(await read(x.body + 16, x.end)); else if (id === C2PA_UUID) add(r.others, ["Content Credentials"]); else { add(r.left, ["uuid"]); continue; }
      r.patches.push([x.at + 4, freed(x, x.head)]);
    }
  }
  const tail = blob.size - top.rest;
  if (tail > 0 && (tail > MAX_HEAD || !blank(await read(top.rest, blob.size)))) add(r.left, ["data after the end"]);
  return r;
}

/** The notes in a video: see readMoov. Throws when the file has no index. */
export async function readVideo(blob) {
  const top = await topBoxes(blob);
  if (!top.some((x) => x.type === "moov")) throw new Error("the video has no index: it may be cut off");
  return scan(blob, top, false);
}

// ---------- HEIC, HEIF, AVIF ----------

/** A note about a second picture (depth, the brightness map of HDR) stays unless it says something about people or places. */
const PERSONAL = /GPS|creator|author|artist|serial|tiff:|CreateDate|DateCreated|CreatorTool|History|DocumentID/i;

/**
 * { exif: [TIFF bytes], xmp: text or "", motion: what scan() says about the videos inside, patches, elsewhere } for a
 * picture. `elsewhere`: a note that is there but cannot be reached.
 */
export async function readHeic(blob) {
  const top = await topBoxes(blob), metaBox = top.find((x) => x.type === "meta");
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
  const motion = await scan(blob, top, true), out = { exif: [], xmp: "", motion, patches: motion.patches, elsewhere: false }, parts = new Map();
  const pitm = kids.find((x) => x.type === "pitm"), main = pitm ? (b[pitm.body] ? u32 : u16)(b, pitm.body + 4) : 0, iref = kids.find((x) => x.type === "iref"), about = new Map();
  if (iref) {
    const wide = b[iref.body] ? 4 : 2, id = (i) => (wide === 4 ? u32(b, i) : u16(b, i));
    for (const x of boxes(b, iref.body + 4, iref.end)) if (x.type === "cdsc") for (let i = x.body + wide + 2; i + wide <= x.end; i += wide) about.set(id(x.body), [...(about.get(id(x.body)) || []), id(i)]);
  }
  const idat = kids.find((x) => x.type === "idat");
  if (iloc && wanted.size) {
    const v = b[iloc.body];
    let i = iloc.body + 4;
    const sizes = [b[i] >> 4, b[i] & 15, b[i + 1] >> 4, v ? b[i + 1] & 15 : 0], [offSize, lenSize, baseSize, idxSize] = sizes;
    const num = (n) => { const r = n === 8 ? u64(b, i) : n === 4 ? u32(b, i) : n === 2 ? u16(b, i) : 0; i += n; return r; };
    i += 2;
    for (let left = num(v < 2 ? 2 : 4); left > 0 && i < iloc.end; left--) {
      const id = num(v < 2 ? 2 : 4), how = v ? num(2) & 15 : 0;
      const source = num(2), base = num(baseSize), count = num(2), step = idxSize + offSize + lenSize, list = [];
      if (i + count * step > iloc.end) break;
      if (!wanted.has(id) || !step) { i += count * step; continue; }
      const start = how === 1 && idat ? metaBox.at + idat.body : 0; // offsets count from the file, or from the box "idat"
      for (let n = count; n > 0; n--) { num(idxSize); const off = num(offSize); list.push([start + base + off, num(lenSize)]); }
      if ((how === 0 || (how === 1 && idat && list.every(([at, len]) => at + len <= metaBox.at + idat.end))) && source === 0 && list.every(([at, len]) => len > 0 && at + len <= blob.size)) parts.set(id, list); else out.elsewhere = true;
    }
  }
  for (const [id, kind] of wanted) {
    const list = parts.get(id);
    if (!list) { out.elsewhere = true; continue; }
    const got = new Uint8Array(await new Blob(list.map(([at, len]) => blob.slice(at, at + len))).arrayBuffer());
    if (got.every((x) => x === 0) || (kind === "exif" && isBlankExif(got)) || (kind === "xmp" && !text(got).trim())) continue;
    if (kind === "xmp" && main && about.get(id)?.length && !about.get(id).includes(main) && !PERSONAL.test(text(got))) continue;
    const clean = new Uint8Array(got.length);
    if (kind === "exif") {
      const at = 4 + u32(got, 0); // the block starts with the distance to its TIFF header
      out.exif.push(at + 8 < got.length ? got.subarray(at) : got.subarray(4));
      clean.set(BLANK_EXIF.subarray(0, got.length));
    } else { out.xmp += text(got); clean.fill(0x20); }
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
  for (let [from, bytes] of [...patches].sort((a, b) => a[0] - b[0])) {
    if (from < at) { bytes = bytes.subarray(at - from); from = at; } // two notes may share their bytes
    if (!bytes.length) continue;
    parts.push(blob.slice(at, from), bytes);
    at = from + bytes.length;
  }
  parts.push(blob.slice(at));
  return parts;
}
