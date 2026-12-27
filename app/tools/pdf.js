import { el, baseName, field, select, number, checkbox, parseRanges, formatBytes, plural, toast, t } from "../util.js";
import * as pdfjsLib from "../../vendor/pdf.min.mjs";
import { copyButton } from "./data.js";
import { getLang } from "../i18n.js";
import { qpdf, qpdfMessage, pdfLock, decryptPdf, PdfPasswordError } from "../qpdf.js";
import { toBrowserImage } from "../heic.js";
import { bareJpeg } from "./metadata.js";
import { inflate, unpredict, toRgba } from "../pdf-pixels.js";
import { nupLayout } from "../nup-layout.js";
import { liftInk } from "../ink.js";
import { inkBoxOf } from "../ink-box.js";
import { stringsIn, simpleGlyphs, subsetGlyphs } from "../font-subset.js";

const { PDFDocument, PDFDict, PDFName, PDFRef, PDFArray, PDFStream, degrees, PageSizes, StandardFonts, rgb } = PDFLib;
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL("../../vendor/pdf.worker.min.mjs", import.meta.url).href;

// One pdf.js worker for the whole app. By default every getDocument() starts its own worker and loads the 1.4 MB
// worker script again, so twenty thumbnails meant twenty workers; a shared one makes each open a few milliseconds.
let sharedWorker = null;
function pdfWorker() {
  if (!sharedWorker || sharedWorker.destroyed) sharedWorker = new pdfjsLib.PDFWorker({ name: "fileforge-pdf" });
  return sharedWorker;
}
/** Open PDF bytes with pdf.js on the shared worker. */
function pdfjsOpen(data) {
  return pdfjsLib.getDocument({ data, isEvalSupported: false, worker: pdfWorker() }).promise;
}

// ---------- leaving nothing behind ----------
// pdf-lib writes every object of a document, reachable or not: a removed page keeps its text in the file, and
// copyPages() drags along whatever a page points at (the pages its links lead to, the whole form behind one field).
// These helpers make "removed" mean removed.

const N = (k) => PDFName.of(k);
const PAGE_PAYLOAD = ["Contents", "Resources", "Annots", "Thumb", "B", "Metadata", "PieceInfo"];
/** Empties a page object, so nothing of it is left even where something still points at it. */
function gutPage(node) { for (const k of PAGE_PAYLOAD) node.delete(N(k)); }

/** The annotation dictionaries of a page as [ref, dict] pairs. */
function annotsOf(page) {
  const ctx = page.doc.context, list = ctx.lookup(page.node.get(N("Annots")));
  if (!(list instanceof PDFArray)) return [];
  return list.asArray().map((ref) => [ref, ctx.lookup(ref)]).filter(([, d]) => d instanceof PDFDict);
}

/** The annotations on the pages at `indices` (all pages by default). One annotation can be on several pages. */
function annotsShown(doc, indices = doc.getPageIndices()) {
  return new Set(indices.flatMap((i) => annotsOf(doc.getPage(i)).map(([, d]) => d)));
}

/**
 * Takes the bookmarks that lead to removed pages out of the outline: their titles are often headings of those pages.
 * What was nested under one and leads to a page that stays moves up a level.
 */
function pruneOutline(doc, lost) {
  const ctx = doc.context, root = ctx.lookup(doc.catalog.get(N("Outlines")));
  if (!(root instanceof PDFDict)) return;
  const dictAt = (o) => { o = ctx.lookup(o); return o instanceof PDFDict ? o : null; };
  const text = (o) => o?.decodeText?.() ?? "", named = new Map(), seen = new Set();
  const tree = (o, depth = 0) => {
    const d = dictAt(o), names = ctx.lookup(d?.get(N("Names"))), kids = ctx.lookup(d?.get(N("Kids")));
    if (names instanceof PDFArray) for (let i = 0; i + 1 < names.size(); i += 2) named.set(text(names.lookup(i)), names.get(i + 1));
    if (kids instanceof PDFArray && depth < 16) for (const k of kids.asArray()) tree(k, depth + 1);
  };
  for (const [k, v] of dictAt(doc.catalog.get(N("Dests")))?.entries() || []) named.set(text(k), v);
  tree(dictAt(doc.catalog.get(N("Names")))?.get(N("Dests")));
  const goesTo = (o, depth = 0) => {
    const v = ctx.lookup(o);
    if (v instanceof PDFArray) return v.get(0);
    if (v instanceof PDFDict) return goesTo(v.get(N("D")), depth + 1);
    return v?.decodeText && depth < 4 ? goesTo(named.get(text(v)), depth + 1) : null;
  };
  let changed = false;
  const children = (owner) => {
    const list = [];
    for (let ref = owner.get(N("First")); ref instanceof PDFRef && !seen.has(ref.tag);) {
      seen.add(ref.tag);
      const d = dictAt(ref);
      if (!d) break;
      const next = d.get(N("Next")), kids = children(d), page = goesTo(d.get(N("Dest")) || dictAt(d.get(N("A")))?.get(N("D")));
      if (page instanceof PDFRef && lost.has(page.tag)) { changed = true; for (const k of [...d.keys()]) d.delete(k); list.push(...kids); }
      else list.push({ ref, d, kids });
      ref = next;
    }
    return list;
  };
  const top = children(root);
  if (!changed) return;
  const link = (ownerRef, owner, list) => {
    const wasOpen = owner === root || !(ctx.lookup(owner.get(N("Count")))?.asNumber() < 0);
    let shown = list.length;
    list.forEach(({ ref, d, kids }, i) => {
      d.set(N("Parent"), ownerRef);
      if (i) d.set(N("Prev"), list[i - 1].ref); else d.delete(N("Prev"));
      if (i + 1 < list.length) d.set(N("Next"), list[i + 1].ref); else d.delete(N("Next"));
      shown += Math.max(0, link(ref, d, kids));
    });
    if (!list.length) { for (const k of ["First", "Last", "Count"]) owner.delete(N(k)); return 0; }
    owner.set(N("First"), list[0].ref); owner.set(N("Last"), list.at(-1).ref);
    owner.set(N("Count"), ctx.obj(wasOpen ? shown : -shown));
    return wasOpen ? shown : -shown;
  };
  const rootRef = doc.catalog.get(N("Outlines"));
  if (top.length && rootRef instanceof PDFRef) link(rootRef, root, top); else doc.catalog.delete(N("Outlines"));
}

/**
 * Empties the annotations and form fields in `dead` (their dictionaries), and every parent field that has nothing left
 * on another page. A button elsewhere may still point at such a field, so taking it off the page is not enough.
 */
function emptyAnnots(ctx, dead) {
  const gone = new Set(dead), queue = [...dead];
  for (const d of queue) {
    const parent = ctx.lookup(d.get(N("Parent")));
    if (d.get(N("Subtype")) === N("Popup") || !(parent instanceof PDFDict) || gone.has(parent)) continue;
    const kids = ctx.lookup(parent.get(N("Kids")));
    if (kids instanceof PDFArray && kids.asArray().every((k) => { const x = ctx.lookup(k); return !(x instanceof PDFDict) || gone.has(x); })) { gone.add(parent); queue.push(parent); }
  }
  for (const d of gone) for (const k of [...d.keys()]) d.delete(k);
}

const CONTENT_NAMES = /\/([^\x00\t\n\f\r ()<>[\]{}/%]+)/g; // not \s: a byte such as A0 is part of a name
/**
 * Many programs give all pages one list of fonts and pictures. A page then "has" the pictures of every other page, and
 * they would stay in the file after their own page is gone. This gives each page, form and pattern a list of only what
 * its own content names. Returns false when some content cannot be read: its list is then left as it is.
 */
function tightenResources(doc) {
  const ctx = doc.context, KEEP = new Set(["DefaultGray", "DefaultRGB", "DefaultCMYK"].map(N));
  let sure = true;
  const dictOf = (o) => { o = ctx.lookup(o); return o instanceof PDFStream ? o.dict : o instanceof PDFDict ? o : null; };
  const namesIn = (stream, names) => {
    if (!(stream instanceof PDFStream)) return;
    try {
      let bytes = stream instanceof PDFLib.PDFRawStream ? (stream.contents.length ? PDFLib.decodePDFRawStream(stream).decode() : stream.contents) : stream.getUnencodedContents?.() ?? stream.getContents();
      // pdf-lib leaves the row predictor in place, which would scramble the names
      let parms = ctx.lookup(stream.dict.get(N("DecodeParms")));
      if (parms instanceof PDFArray) { parms = parms.asArray().map((p) => ctx.lookup(p)).filter((p) => p instanceof PDFDict); if (parms.length > 1) throw new Error("predictors"); parms = parms[0]; }
      const num = (k, d) => ctx.lookup(parms.get(N(k)))?.asNumber() ?? d;
      if (parms instanceof PDFDict && num("Predictor", 1) > 1) {
        if (num("BitsPerComponent", 8) !== 8) throw new Error("predictor");
        const row = num("Colors", 1) * num("Columns", 1) + (num("Predictor", 1) >= 10 ? 1 : 0), full = new Uint8Array(Math.ceil(bytes.length / row) * row);
        full.set(bytes); // the last row may be cut short
        bytes = unpredict(full, num("Predictor", 1), num("Colors", 1), num("Columns", 1));
      }
      let text = "";
      for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
      for (const m of text.matchAll(CONTENT_NAMES)) names.add(PDFName.of(m[1]));
    } catch (_) { sure = false; }
  };
  const streamsOf = (o) => { o = ctx.lookup(o); return o instanceof PDFArray ? o.asArray().map((x) => ctx.lookup(x)) : [o]; };
  const procs = (font) => { const p = dictOf(font.get(N("CharProcs"))); return p ? p.values().map((x) => ctx.lookup(x)) : []; };
  const tighten = (owner, resources, streams) => {
    const names = new Set(), done = new Set();
    for (const s of streams) namesIn(s, names);
    // What is used but has no list of its own reads from this one, so its names count too.
    for (let grew = true; grew;) {
      grew = false;
      for (const [, group] of resources.entries()) {
        const g = dictOf(group);
        if (!g) continue;
        for (const [name, value] of g.entries()) {
          if (!names.has(name) || done.has(value)) continue;
          done.add(value); grew = true;
          let v = ctx.lookup(value);
          const mask = v instanceof PDFDict ? dictOf(v.get(N("SMask"))) : null;
          if (mask) v = ctx.lookup(mask.get(N("G")));
          const d = dictOf(v);
          if (!d) continue;
          const own = dictOf(d.get(N("Resources")));
          if (own) {
            // Names its own list lacks: some viewers then look in the page's list.
            const used = new Set(), listed = new Set(own.values().flatMap((x) => dictOf(x)?.keys() || []));
            if (v instanceof PDFStream) namesIn(v, used);
            for (const n of used) if (!listed.has(n)) names.add(n);
          } else if (v instanceof PDFStream && (d.get(N("Subtype")) === N("Form") || d.has(N("PatternType")))) namesIn(v, names);
          else if (d.get(N("Subtype")) === N("Type3")) for (const p of procs(d)) namesIn(p, names);
        }
      }
    }
    const own = ctx.obj({});
    let less = false;
    for (const [key, group] of resources.entries()) {
      const g = dictOf(group);
      if (!g || ctx.lookup(group) instanceof PDFStream) { own.set(key, group); continue; }
      const kept = ctx.obj({});
      for (const [name, value] of g.entries()) if (names.has(name) || KEEP.has(name)) kept.set(name, value); else less = true;
      own.set(key, kept);
    }
    if (less) owner.set(N("Resources"), own);
  };
  const attempt = (owner, resources, streams) => {
    const before = sure;
    sure = true;
    const old = owner.get(N("Resources"));
    tighten(owner, resources, streams);
    if (!sure) { if (old) owner.set(N("Resources"), old); else owner.delete(N("Resources")); }
    sure &&= before;
  };
  for (const [, obj] of ctx.enumerateIndirectObjects()) {
    const d = obj instanceof PDFStream ? obj.dict : obj instanceof PDFDict ? obj : null, res = d && dictOf(d.get(N("Resources")));
    if (!res) continue;
    if (obj instanceof PDFStream) attempt(d, res, [obj]);
    else if (d.get(N("Subtype")) === N("Type3")) attempt(d, res, procs(d));
  }
  for (const page of doc.getPages()) {
    const res = page.node.Resources();
    if (!res) continue;
    const looks = []; // appearances of annotations without a list of their own
    for (const [, a] of annotsOf(page)) for (const v of dictOf(a.get(N("AP")))?.values() || []) {
      const s = ctx.lookup(v);
      for (const x of s instanceof PDFStream ? [s] : s instanceof PDFDict ? s.values().map((y) => ctx.lookup(y)) : []) if (x instanceof PDFStream && !x.dict.has(N("Resources"))) looks.push(x);
    }
    if (!page.node.has(N("Resources"))) page.node.set(N("Resources"), res); // from here on its own, not inherited
    attempt(page.node, res, [...streamsOf(page.node.get(N("Contents"))).filter(Boolean), ...looks]);
  }
  // The list that pages used to inherit still names everything the removed pages had.
  for (const [, obj] of ctx.enumerateIndirectObjects()) if (obj instanceof PDFDict && obj.get(N("Type")) === N("Pages")) obj.delete(N("Resources"));
  return sure;
}

/** Deletes every object the document no longer reaches from its trailer. Returns how many went. */
function dropOrphans(doc) {
  const ctx = doc.context, seen = new Set();
  const stack = [ctx.trailerInfo.Root, ctx.trailerInfo.Info, ctx.trailerInfo.Encrypt, ctx.trailerInfo.ID].filter(Boolean);
  while (stack.length) {
    const o = stack.pop();
    if (o instanceof PDFRef) { if (seen.has(o.tag)) continue; seen.add(o.tag); const v = ctx.lookup(o); if (v) stack.push(v); }
    else if (o instanceof PDFStream) stack.push(o.dict);
    else if (o instanceof PDFDict) for (const [, v] of o.entries()) stack.push(v);
    else if (o instanceof PDFArray) for (const v of o.asArray()) stack.push(v);
  }
  let n = 0;
  for (const [ref] of ctx.enumerateIndirectObjects()) if (!seen.has(ref.tag)) { ctx.delete(ref); n++; }
  return n;
}

/** The text of a content stream (its operators), or null when it cannot be read. */
function contentText(stream) {
  try {
    const bytes = stream instanceof PDFLib.PDFRawStream ? (stream.contents.length ? PDFLib.decodePDFRawStream(stream).decode() : stream.contents) : stream.getUnencodedContents?.() ?? stream.getContents();
    let text = "";
    for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
    return text;
  } catch (_) { return null; }
}

/** Page objects that are in the file but not in the page tree: what is left of a page deleted by another program. */
function lostPages(doc) {
  const live = new Set();
  doc.catalog.Pages().traverse((node) => { live.add(node); });
  return doc.context.enumerateIndirectObjects().map(([, o]) => o).filter((o) => o instanceof PDFDict && o.get(N("Type")) === N("Page") && !live.has(o));
}

/**
 * Pictures and blocks (drawn blocks, text of a page) that are in the file but on no page, as after a page was deleted by
 * a program that leaves its content in place. Returns { pictures, blocks }. Changes `doc`: give it a copy that is not
 * needed later.
 */
function unusedContent(doc) {
  const ctx = doc.context, found = new Map(), masks = new Set(), Image = N("Image"), Form = N("Form");
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFStream)) continue;
    const kind = obj.dict.get(N("Subtype"));
    if (kind === Image || kind === Form || (!kind && !obj.dict.has(N("Type")))) found.set(ref, { kind, obj });
    for (const k of ["SMask", "Mask"]) { const m = obj.dict.get(N(k)); if (m instanceof PDFRef) masks.add(m.tag); }
  }
  if (!found.size) return { pictures: 0, blocks: 0 };
  for (const node of lostPages(doc)) gutPage(node); // a bookmark or a link may still lead there
  tightenResources(doc);
  dropOrphans(doc);
  const left = [...found].filter(([ref]) => !masks.has(ref.tag) && !ctx.lookup(ref)).map(([, x]) => x);
  const writes = (stream) => { const text = contentText(stream) || ""; return /(^|\s)BT\s/.test(text) && /[\])>]\s*T[jJ]\b/.test(text); };
  return { pictures: left.filter((x) => x.kind === Image).length, blocks: left.filter((x) => x.kind === Form || (!x.kind && writes(x.obj))).length };
}

/** Removes form fields whose every widget sat on a deleted page (`gone` holds the tags of those pages' annotations). */
function pruneFields(doc, gone) {
  const ctx = doc.context, form = ctx.lookup(doc.catalog.get(N("AcroForm")));
  if (!(form instanceof PDFDict) || !gone.size) return;
  const dead = (ref) => {
    const d = ref instanceof PDFRef ? ctx.lookup(ref) : null;
    if (!(d instanceof PDFDict)) return false;
    const kids = ctx.lookup(d.get(N("Kids")));
    if (!(kids instanceof PDFArray)) return gone.has(ref.tag);
    const keep = kids.asArray().filter((k) => !dead(k));
    if (!keep.length && kids.size()) return true;
    d.set(N("Kids"), ctx.obj(keep));
    return false;
  };
  const fields = ctx.lookup(form.get(N("Fields")));
  if (fields instanceof PDFArray) form.set(N("Fields"), ctx.obj(fields.asArray().filter((f) => !dead(f))));
}

/**
 * Call right before save() wherever pages were removed or only some were copied. Empties page objects that are no
 * longer in the page tree, cuts widgets loose from a form the document does not have, and drops what became unreachable.
 * Returns false when some page content could not be read, so something of a removed page may still be listed.
 */
function sweepPdf(doc) {
  const ctx = doc.context, live = new Set();
  doc.catalog.Pages().traverse((node, ref) => { if (node.get(N("Type")) === N("Page")) live.add(ref.tag); });
  const lost = new Set(), shown = new Set(), dead = [];
  for (const page of doc.getPages()) for (const [, a] of annotsOf(page)) shown.add(a);
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFDict) || obj.get(N("Type")) !== N("Page") || live.has(ref.tag)) continue;
    lost.add(ref.tag);
    for (const [, a] of annotsOf({ doc, node: obj })) if (!shown.has(a)) dead.push(a);
    gutPage(obj);
  }
  if (!doc.catalog.has(N("AcroForm"))) {
    const kinds = ["Tx", "Btn", "Ch", "Sig"].map(N);
    for (const a of shown) {
      if (a.get(N("Subtype")) !== N("Widget")) continue;
      a.delete(N("Parent"));
      const sig = ctx.lookup(a.get(N("V")));
      if (sig instanceof PDFDict) sig.delete(N("Reference")); // points at the whole old document
    }
    // fields that came along only because a button points at them
    for (const [, obj] of ctx.enumerateIndirectObjects()) if (obj instanceof PDFDict && !shown.has(obj) && (obj.get(N("Subtype")) === N("Widget") || kinds.includes(ctx.lookup(obj.get(N("FT")))))) dead.push(obj);
  }
  // a reply keeps no link to a comment that went with its page
  for (const a of shown) { const to = ctx.lookup(a.get(N("IRT"))); if (to && !shown.has(to)) { a.delete(N("IRT")); a.delete(N("RT")); } }
  if (lost.size) pruneOutline(doc, lost);
  emptyAnnots(ctx, dead);
  // the structure tree of a tagged PDF repeats text for screen readers
  if (lost.size) for (const [, obj] of ctx.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFDict)) continue;
    // the page is named on the element itself or on its pieces of content
    const kids = ctx.lookup(obj.get(N("K"))), pieces = (kids instanceof PDFArray ? kids.asArray().map((k) => ctx.lookup(k)) : [kids]).filter((k) => k instanceof PDFDict && !k.has(N("S")));
    const pages = [obj, ...pieces].map((d) => d.get(N("Pg"))).filter((r) => r instanceof PDFRef);
    if (pages.some((r) => lost.has(r.tag))) for (const k of ["ActualText", "Alt", "E", "T"]) obj.delete(N(k));
  }
  const sure = tightenResources(doc);
  dropOrphans(doc);
  return sure;
}

// ---------- the page as it is seen ----------
// A page can be turned (/Rotate) and cropped (CropBox), and its box need not start at 0,0. Tools that place something
// "bottom right" or cut "the top margin" mean the page as the reader sees it, so they work through this view.

/** The part of the page a viewer shows: CropBox within MediaBox. Either can be written with its corners swapped. */
function visibleBox(page) {
  const sides = ({ x, y, width, height }) => [Math.min(x, x + width), Math.min(y, y + height), Math.max(x, x + width), Math.max(y, y + height)];
  const m = sides(page.getMediaBox()), c = sides(page.getCropBox());
  const v = [Math.max(m[0], c[0]), Math.max(m[1], c[1]), Math.min(m[2], c[2]), Math.min(m[3], c[3])];
  const [x0, y0, x1, y1] = v[2] > v[0] && v[3] > v[1] ? v : m;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** Visible size of a page, its rotation, and at(x, y): a point of the view (origin bottom-left, y up) in page coordinates. */
function pageView(page) {
  const b = visibleBox(page), r = ((page.getRotation().angle % 360) + 360) % 360;
  const turned = r === 90 || r === 270;
  return {
    width: turned ? b.height : b.width, height: turned ? b.width : b.height, angle: r, box: b,
    at(x, y) {
      const [px, py] = r === 90 ? [b.width - y, x] : r === 180 ? [b.width - x, b.height - y] : r === 270 ? [y, b.height - x] : [x, y];
      return { x: b.x + px, y: b.y + py };
    },
  };
}

/** Crops a page to a rectangle of its view (corners x0,y0 – x1,y1, origin bottom-left). */
function cropToView(page, view, x0, y0, x1, y1) {
  const a = view.at(x0, y0), c = view.at(x1, y1);
  page.setCropBox(Math.min(a.x, c.x), Math.min(a.y, c.y), Math.abs(c.x - a.x), Math.abs(c.y - a.y));
}

/**
 * Embeds every page of `src` into `doc` the way it is seen: cut to its crop box and turned upright. Returns
 * [{ page, width, height }]; draw with drawPage(e.page, { x, y, xScale, yScale }) because pdf-lib does not know the
 * turned size.
 */
async function embedSeen(doc, src) {
  const pages = src.getPages(), views = pages.map(pageView);
  // pdf-lib refuses pages with no content stream (blank pages): give them an empty one
  for (const p of pages) if (!p.node.get(N("Contents"))) p.node.set(N("Contents"), src.context.register(src.context.stream("")));
  const boxes = views.map(({ box: b }) => ({ left: b.x, bottom: b.y, right: b.x + b.width, top: b.y + b.height }));
  const matrices = views.map(({ box: b, angle: r }) =>
    r === 90 ? [0, -1, 1, 0, -b.y, b.x + b.width]
      : r === 180 ? [-1, 0, 0, -1, b.x + b.width, b.y + b.height]
        : r === 270 ? [0, 1, -1, 0, b.y + b.height, -b.x]
          : [1, 0, 0, 1, -b.x, -b.y]);
  const embedded = await doc.embedPages(pages, boxes, matrices);
  return embedded.map((page, i) => ({ page, width: views[i].width, height: views[i].height }));
}

/** Render pages of a PDF file with pdf.js. Calls onPage(canvas, pageNumber, widthPt, heightPt). */
async function renderPages(file, scale, indices, onPage, progress) {
  const data = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjsOpen(data);
  try {
    const pages = indices || Array.from({ length: doc.numPages }, (_, i) => i);
    progress?.start(pages.length);
    for (const i of pages) {
      await progress?.tick(t("Page {n}", { n: i + 1 }));
      const page = await doc.getPage(i + 1);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
      // "print" intent renders through promises rather than requestAnimationFrame, so it also works in background tabs.
      await page.render({ canvasContext: ctx, viewport, intent: "print" }).promise;
      await onPage(canvas, i + 1, base.width, base.height);
      page.cleanup();
    }
    return doc.numPages;
  } finally {
    await doc.destroy();
  }
}

// ---------- page thumbnails ----------

let openDocs = [];
async function openDoc(file) {
  const data = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjsOpen(data);
  openDocs.push(doc);
  return doc;
}
/** Frees the pdf.js documents behind thumbnails of a previous render. */
function closeDocs() {
  for (const d of openDocs) d.destroy().catch(() => {});
  openDocs = [];
}

async function renderThumb(doc, pageIndex, width) {
  const page = await doc.getPage(pageIndex + 1);
  const scale = width / page.getViewport({ scale: 1 }).width;
  const vp = page.getViewport({ scale });
  const c = document.createElement("canvas");
  c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, viewport: vp, intent: "print" }).promise;
  page.cleanup();
  return c;
}

/** First page of a PDF as a canvas no larger than `size` px, plus the page count (for the file list). */
export async function pdfThumbnail(file, size) {
  const data = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjsOpen(data);
  try {
    const page = await doc.getPage(1);
    const vp1 = page.getViewport({ scale: 1 });
    const canvas = await renderThumb(doc, 0, Math.round(size * Math.min(1, vp1.width / vp1.height)));
    return { canvas, pages: doc.numPages };
  } finally { await doc.destroy(); }
}

/** Page tiles for `indices`: the first screenful renders right away, the rest as they scroll into view. */
function pageTiles(doc, grid, indices, width = 104, board = false) {
  const EAGER = 24;
  const paint = (t) => { const i = Number(t.dataset.page); renderThumb(doc, i, width).then((c) => { t.querySelector(".ph")?.replaceWith(c); }).catch(() => {}); };
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) { if (!e.isIntersecting) continue; io.unobserve(e.target); paint(e.target); }
  }, { root: grid, rootMargin: "240px" });
  const tiles = indices.map((i, k) => {
    // On a board the tile holds buttons of its own (rotate, remove) and is dragged: a button may do neither everywhere.
    const t = el(board ? "div" : "button", { ...(board ? { role: "listitem", tabindex: "0" } : { type: "button" }), class: "page", "data-page": String(i), title: `Page ${i + 1}` }, [el("div", { class: "ph" }), el("span", { class: "page-n", text: String(i + 1) })]);
    if (k < EAGER) paint(t); else io.observe(t);
    return t;
  });
  grid.append(...tiles);
  return tiles;
}

/**
 * Every page of a PDF, full width, rendered with pdf.js into `container` as it scrolls into view (for the
 * preview dialog; works without the browser's own PDF viewer). Returns a function that frees the document.
 */
export async function renderPdfPages(file, container, width) {
  const data = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjsOpen(data);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  let closed = false;
  const paint = (sheet) => {
    renderThumb(doc, Number(sheet.dataset.page), Math.round(width * dpr)).then((c) => { if (!closed) sheet.querySelector(".ph")?.replaceWith(c); }).catch(() => {});
  };
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting || closed) continue;
      io.unobserve(e.target);
      paint(e.target);
    }
  }, { root: container, rootMargin: "600px" });
  const EAGER = 3; // the pages on screen right away, even where IntersectionObserver is slow to report
  const first = (await doc.getPage(1)).getViewport({ scale: 1 });
  for (let i = 0; i < doc.numPages; i++) {
    const sheet = el("div", { class: "pdf-sheet", "data-page": String(i) }, [
      el("div", { class: "ph", style: `aspect-ratio: ${first.width} / ${first.height}` }),
      el("span", { class: "page-n", text: `${i + 1} / ${doc.numPages}` }),
    ]);
    container.append(sheet);
    if (i < EAGER) paint(sheet); else io.observe(sheet);
  }
  return () => { closed = true; io.disconnect(); doc.destroy().catch(() => {}); };
}

/** "1-3, 5" for a set of 0-based page indices. */
function rangesText(set, total) {
  const idx = [...set].filter((i) => i >= 0 && i < total).sort((a, b) => a - b);
  const parts = [];
  for (let k = 0; k < idx.length; k++) {
    let end = k;
    while (end + 1 < idx.length && idx[end + 1] === idx[end] + 1) end++;
    parts.push(end > k ? `${idx[k] + 1}-${idx[end] + 1}` : String(idx[k] + 1));
    k = end;
  }
  return parts.join(", ");
}

/**
 * Clickable page thumbnails kept in sync with a "1-3, 5" text input: click toggles a page, shift-click selects a
 * range, typing in the input updates the tiles.
 */
async function pagePicker(root, file, input) {
  const grid = el("div", { class: "pages", role: "group", "aria-label": "Pages" });
  const hint = el("div", { class: "stat", text: "Loading pages…" });
  root.append(hint, grid);
  let doc;
  try { doc = await openDoc(file); } catch (err) { hint.textContent = err.message; return; }
  const total = doc.numPages;
  const tiles = pageTiles(doc, grid, Array.from({ length: total }, (_, i) => i));
  let selected = new Set();
  let last = null;
  const paint = () => { tiles.forEach((t, i) => { t.classList.toggle("on", selected.has(i)); t.setAttribute("aria-pressed", selected.has(i) ? "true" : "false"); }); hint.textContent = selected.size ? t("{pages} selected · click to toggle, shift-click for a range", { pages: plural(selected.size, "page") }) : t("Click pages to select them, or type ranges above"); };
  const fromInput = () => { try { selected = new Set(input.value.trim() ? parseRanges(input.value, total) : []); } catch (_) { selected = new Set(); } paint(); };
  input.addEventListener("input", fromInput);
  tiles.forEach((t, i) => t.addEventListener("click", (e) => {
    if (e.shiftKey && last !== null) { const [a, b] = last < i ? [last, i] : [i, last]; for (let k = a; k <= b; k++) selected.add(k); }
    else if (selected.has(i)) selected.delete(i); else selected.add(i);
    last = i;
    input.value = rangesText(selected, total);
    input.dispatchEvent(new Event("change", { bubbles: true }));
    paint();
  }));
  fromInput();
}

function toBlob(canvas, mime, quality) {
  return new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error("Encoding failed"))), mime, quality));
}

async function loadPdf(file) {
  let bytes = await file.arrayBuffer();
  let doc;
  try {
    // updateMetadata: false keeps the file's own Info dictionary; pdf-lib would otherwise stamp its Producer and dates.
    doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  } catch (err) {
    throw new Error(t("{name} is not a readable PDF ({error})", { name: file.name, error: err.message || err }));
  }
  if (!doc.isEncrypted) return doc;
  // pdf-lib cannot read encrypted content. A file that is only restricted (printing, copying) opens with an empty
  // password, so decrypt it with qpdf and carry on; one that needs a password to open goes to Unlock PDF first.
  try {
    bytes = await decryptPdf(new Uint8Array(bytes), "");
  } catch (err) {
    if (err instanceof PdfPasswordError) throw new Error(t("{name} is password-protected. Remove the password with Unlock PDF first.", { name: file.name }));
    throw new Error(`${file.name}: ${err.message || err}`);
  }
  return PDFDocument.load(bytes, { updateMetadata: false });
}

async function pageCount(file) {
  return (await loadPdf(file)).getPageCount();
}

function pdfBlob(bytes) {
  return new Blob([bytes], { type: "application/pdf" });
}

// ---------- fonts ----------
// The 14 standard PDF fonts only cover WinAnsi (Latin-1 plus a few symbols). Anything else (Cyrillic, Greek,
// extended Latin) is drawn with a bundled Noto Sans subset through fontkit, both loaded only when first needed.

const WINANSI = /^[\x20-\x7e\xa0-\xff\u20ac\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u017d\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u017e\u0178]*$/;
let fontkitLoading = null;
const fontCache = {};

function loadFontkit() {
  if (globalThis.fontkit) return Promise.resolve(globalThis.fontkit);
  fontkitLoading ??= new Promise((resolve, reject) => {
    const s = el("script", { src: new URL("../../vendor/fontkit.umd.min.js", import.meta.url).href });
    s.onload = () => resolve(globalThis.fontkit);
    s.onerror = () => reject(new Error("Could not load the font engine for non-Latin text"));
    document.head.append(s);
  });
  return fontkitLoading;
}

/** A font that can draw `text`: Helvetica for WinAnsi text, otherwise an embedded Noto Sans subset. */
async function fontFor(doc, text, bold) {
  if (WINANSI.test(text)) return doc.embedFont(bold ? StandardFonts.HelveticaBold : StandardFonts.Helvetica);
  const fontkit = await loadFontkit();
  const name = bold ? "NotoSans-Bold" : "NotoSans-Regular";
  fontCache[name] ??= await (await fetch(new URL(`../../vendor/fonts/${name}.ttf`, import.meta.url))).arrayBuffer();
  doc.registerFontkit(fontkit);
  return doc.embedFont(fontCache[name], { subset: true });
}

// ---------- merge ----------

const mergeTool = {
  id: "pdf-merge",
  title: "Merge PDF",
  description: "Combine several PDFs into one. Use the arrows in the file list to set the order.",
  accept: "application/pdf,.pdf",
  orderable: true,
  hint: "Add two or more PDF files",
  runLabel: "Merge",
  renderOptions(root, files) {
    const info = el("div", { class: "stat", text: "Counting pages…" });
    root.append(info);
    Promise.all(files.map(pageCount))
      .then((counts) => { info.textContent = t("{files}, {pages} in total", { files: plural(files.length, "file"), pages: plural(counts.reduce((a, b) => a + b, 0), "page") }); })
      .catch((err) => { info.textContent = err.message; });
  },
  async run(files, _root, progress) {
    if (files.length < 2) throw new Error("Add at least two PDF files");
    const out = await PDFDocument.create();
    for (const file of files) {
      await progress?.tick(file.name);
      const src = await loadPdf(file);
      const pages = await out.copyPages(src, src.getPageIndices());
      pages.forEach((p) => out.addPage(p));
    }
    return [{ name: "merged.pdf", blob: pdfBlob(await out.save()), note: plural(out.getPageCount(), "page") }];
  },
};

// ---------- split ----------

const splitTool = {
  id: "pdf-split",
  title: "Split PDF",
  description: "Extract chosen pages into a new PDF, save every page as its own file, or cut the document into equal chunks.",
  accept: "application/pdf,.pdf",
  multiple: false,
  hint: "One PDF file",
  runLabel: "Split",
  renderOptions(root, files) {
    const mode = select([["ranges", "Extract pages (e.g. 1-3, 7)"], ["each", "Every page as a separate PDF"], ["chunks", "Split every N pages"], ["size", "Parts no larger than a size limit"]], "ranges");
    const ranges = el("input", { type: "text", placeholder: "1-3, 7, 10-12" });
    const chunk = number(1, { min: 1 });
    const size = number(5, { min: 0.1, step: "0.1" });
    const rangesRow = el("div", { class: "row" }, [field("Pages", ranges)]);
    const chunkRow = el("div", { class: "row", hidden: true }, [field("Pages per file", chunk)]);
    const sizeRow = el("div", { class: "row", hidden: true }, [field("Each part up to (MB)", size, "For upload forms and e-mail: the pages stay as they are, the document is cut where a part would grow past the limit")]);
    mode.addEventListener("change", () => { rangesRow.hidden = mode.value !== "ranges"; chunkRow.hidden = mode.value !== "chunks"; sizeRow.hidden = mode.value !== "size"; });
    const info = el("div", { class: "stat", text: "Counting pages…" });
    const picker = el("div");
    mode.addEventListener("change", () => { picker.hidden = mode.value !== "ranges"; });
    root.append(el("div", { class: "row" }, [field("Mode", mode)]), rangesRow, chunkRow, sizeRow, info, picker);
    pageCount(files[0]).then((n) => { info.textContent = `${files[0].name}: ${plural(n, "page")}`; this.total = n; }).catch((err) => { info.textContent = err.message; });
    closeDocs(); pagePicker(picker, files[0], ranges);
    this.opts = { mode, ranges, chunk, size };
  },
  async run(files, _root, progress) {
    const file = files[0];
    const src = await loadPdf(file);
    const total = src.getPageCount();
    const base = baseName(file.name);
    const o = this.opts;
    const extract = async (indices, name) => {
      const doc = await PDFDocument.create();
      const pages = await doc.copyPages(src, indices);
      pages.forEach((p) => doc.addPage(p));
      const sure = sweepPdf(doc);
      return { name, blob: pdfBlob(await doc.save()), note: plural(indices.length, "page") + (sure || indices.length === total ? "" : ` · ${t("parts of the other pages may still be inside")}`) };
    };
    if (o.mode.value === "ranges") {
      const indices = parseRanges(o.ranges.value, total);
      return [await extract(indices, `${base}-pages.pdf`)];
    }
    if (o.mode.value === "each") {
      const out = [];
      const pad = String(total).length;
      for (let i = 0; i < total; i++) out.push(await extract([i], `${base}-${String(i + 1).padStart(pad, "0")}.pdf`));
      return out;
    }
    if (o.mode.value === "size") {
      const limit = (Number(o.size.value) || 0) * 1024 * 1024;
      if (!limit) throw new Error("Enter the size limit");
      const range = (a, n) => Array.from({ length: n }, (_, k) => a + k);
      const out = [];
      // Page sizes are not additive (fonts and pictures are shared), so each part is built and measured: start from a
      // guess by average page size, then take fewer pages until it fits, or more while there is clear room.
      let guess = Math.max(1, Math.floor((total * limit) / file.size));
      for (let start = 0; start < total;) {
        await progress?.tick(t("part {n}", { n: out.length + 1 }));
        let n = Math.min(guess, total - start), part = await extract(range(start, n), "");
        while (part.blob.size > limit && n > 1) { n = Math.max(1, Math.min(n - 1, Math.floor((n * limit) / part.blob.size * 0.95))); part = await extract(range(start, n), ""); }
        while (part.blob.size < limit * 0.7 && start + n < total) {
          const more = Math.min(total - start, Math.max(n + 1, Math.floor((n * limit) / part.blob.size * 0.9)));
          const bigger = await extract(range(start, more), "");
          if (bigger.blob.size > limit) break;
          n = more; part = bigger;
        }
        if (part.blob.size > limit) part.note = `${part.note} · ${t("one page alone is over {limit}", { limit: formatBytes(limit) })}`;
        else part.note = `${part.note} · ${formatBytes(part.blob.size)}`;
        out.push(part); start += n; guess = n;
      }
      const pad = String(out.length).length;
      out.forEach((p, k) => { p.name = `${base}-part${String(k + 1).padStart(pad, "0")}.pdf`; });
      return out;
    }
    const n = Math.max(1, Number(o.chunk.value) || 1);
    const out = [];
    for (let start = 0, part = 1; start < total; start += n, part++) {
      const indices = [];
      for (let i = start; i < Math.min(start + n, total); i++) indices.push(i);
      out.push(await extract(indices, `${base}-part${part}.pdf`));
    }
    return out;
  },
};

// ---------- rotate ----------

const rotatePdfTool = {
  id: "pdf-rotate",
  title: "Rotate PDF",
  description: "Rotate all pages or just some of them. Works on several PDFs at once.",
  accept: "application/pdf,.pdf",
  hint: "One or more PDF files",
  runLabel: "Rotate",
  renderOptions(root, files) {
    const angle = select([["90", "90° right"], ["270", "90° left"], ["180", "180°"]], "90");
    const which = select([["all", "All pages"], ["ranges", "Only these pages"]], "all");
    const ranges = el("input", { type: "text", placeholder: "1, 3-5" });
    const rangesField = field("Pages", ranges);
    rangesField.hidden = true;
    const picker = el("div", { hidden: true });
    which.addEventListener("change", () => { rangesField.hidden = which.value !== "ranges"; picker.hidden = which.value !== "ranges"; });
    root.append(el("div", { class: "row" }, [field("Rotation", angle), field("Apply to", which), rangesField]), picker);
    if (files.length > 1) picker.append(el("div", { class: "stat", text: t("Pages of {name}; the same page numbers are rotated in every file.", { name: files[0].name }) }));
    closeDocs(); pagePicker(picker, files[0], ranges);
    this.opts = { angle, which, ranges };
  },
  async run(files, _root, progress) {
    const o = this.opts;
    const out = [];
    for (const file of files) {
      await progress?.tick(file.name);
      const doc = await loadPdf(file);
      const total = doc.getPageCount();
      const indices = o.which.value === "all" ? doc.getPageIndices() : parseRanges(o.ranges.value, total);
      for (const i of indices) {
        const page = doc.getPage(i);
        page.setRotation(degrees((page.getRotation().angle + Number(o.angle.value)) % 360));
      }
      out.push({ name: `${baseName(file.name)}-rotated.pdf`, blob: pdfBlob(await doc.save()), note: t("{n} of {total} pages", { n: indices.length, total }) });
    }
    return out;
  },
};

// ---------- images to pdf ----------

async function reencode(file, mime, quality) {
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" }); // apply the EXIF rotation of phone photos
  const c = document.createElement("canvas");
  c.width = bitmap.width; c.height = bitmap.height;
  const ctx = c.getContext("2d");
  if (mime === "image/jpeg") { ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, c.width, c.height); }
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const blob = await new Promise((res) => c.toBlob(res, mime, quality));
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * A picture file as a pdf-lib image. HEIC is decoded first; JPEGs go in as they are, minus the camera's EXIF block
 * (GPS position, device, the thumbnail of the uncropped shot); rotated phone photos are re-encoded upright because
 * pdf-lib embeds the raw file. With `jpeg`, everything else becomes a JPEG on white too, so it can be shrunk later.
 */
async function embedPicture(doc, file, { jpeg = false } = {}) {
  file = await toBrowserImage(file);
  if (file.type === "image/jpeg") {
    const bytes = await file.arrayBuffer();
    return doc.embedJpg(jpegOrientation(new Uint8Array(bytes)) === 1 ? bareJpeg(bytes) : await reencode(file, "image/jpeg", 0.92));
  }
  if (jpeg) return doc.embedJpg(await reencode(file, "image/jpeg", 0.92));
  return doc.embedPng(file.type === "image/png" ? await file.arrayBuffer() : await reencode(file, "image/png"));
}

/** EXIF Orientation (1-8) of a JPEG, or 1 when there is none. */
function jpegOrientation(b) {
  if (b[0] !== 0xff || b[1] !== 0xd8) return 1;
  let i = 2;
  while (i + 4 <= b.length && b[i] === 0xff) {
    const marker = b[i + 1];
    if (marker === 0xda) break;
    const len = (b[i + 2] << 8) | b[i + 3];
    if (marker === 0xe1 && b[i + 4] === 0x45 && b[i + 5] === 0x78) { // "Ex" of Exif
      const t = i + 10; // TIFF header
      const le = b[t] === 0x49;
      const r16 = (k) => (le ? b[k] | (b[k + 1] << 8) : (b[k] << 8) | b[k + 1]);
      const r32 = (k) => (le ? (b[k] | (b[k + 1] << 8) | (b[k + 2] << 16) | (b[k + 3] << 24)) >>> 0 : ((b[k] << 24) | (b[k + 1] << 16) | (b[k + 2] << 8) | b[k + 3]) >>> 0);
      const ifd = t + r32(t + 4);
      const n = r16(ifd);
      for (let k = 0; k < n; k++) {
        const e = ifd + 2 + k * 12;
        if (r16(e) === 0x0112) return r16(e + 8) || 1;
      }
      return 1;
    }
    i += 2 + len;
  }
  return 1;
}

const imagesToPdfTool = {
  id: "images-to-pdf",
  title: "Images to PDF",
  description: "Put one image per page into a single PDF. Order them with the arrows in the file list.",
  accept: "image/*",
  orderable: true,
  hint: "JPG, PNG, WebP, GIF, BMP, HEIC — multiple files allowed",
  runLabel: "Create PDF",
  renderOptions(root) {
    const size = select([["fit", "Page fits each image"], ["a4p", "A4 portrait"], ["a4l", "A4 landscape"], ["letterp", "Letter portrait"], ["letterl", "Letter landscape"]], "fit");
    const margin = number(20, { min: 0, max: 200 });
    const marginField = field("Margin (pt)", margin);
    marginField.hidden = true;
    const dpi = select([["72", "72 dpi (1 px = 1 pt, huge pages)"], ["96", "96 dpi (screen)"], ["150", "150 dpi"], ["300", "300 dpi (print)"]], "150");
    const dpiField = field("Image resolution", dpi, "Sets the page size: a 3000 px wide photo is 20 in at 150 dpi");
    size.addEventListener("change", () => { marginField.hidden = size.value === "fit"; dpiField.hidden = size.value !== "fit"; });
    root.append(el("div", { class: "row" }, [field("Page size", size), dpiField, marginField]));
    this.opts = { size, margin, dpi };
  },
  async run(files, _root, progress) {
    const o = this.opts;
    const doc = await PDFDocument.create();
    for (let file of files) {
      await progress?.tick(file.name);
      const image = await embedPicture(doc, file);
      const { width: iw, height: ih } = image;
      if (o.size.value === "fit") {
        const k = 72 / (Number(o.dpi.value) || 150);
        const page = doc.addPage([iw * k, ih * k]);
        page.drawImage(image, { x: 0, y: 0, width: iw * k, height: ih * k });
        continue;
      }
      const base = o.size.value.startsWith("a4") ? PageSizes.A4 : PageSizes.Letter;
      const landscape = o.size.value.endsWith("l");
      const [pw, ph] = landscape ? [base[1], base[0]] : base;
      const m = Number(o.margin.value) || 0;
      const k = Math.min((pw - 2 * m) / iw, (ph - 2 * m) / ih);
      const w = iw * k, h = ih * k;
      const page = doc.addPage([pw, ph]);
      page.drawImage(image, { x: (pw - w) / 2, y: (ph - h) / 2, width: w, height: h });
    }
    return [{ name: files.length === 1 ? `${baseName(files[0].name)}.pdf` : "images.pdf", blob: pdfBlob(await doc.save()), note: plural(files.length, "page") }];
  },
};

// ---------- pdf to images ----------

const pdfToImagesTool = {
  id: "pdf-to-images",
  title: "PDF to images",
  description: "Render pages as PNG or JPEG at the resolution you choose.",
  accept: "application/pdf,.pdf",
  multiple: false,
  hint: "One PDF file",
  runLabel: "Render pages",
  renderOptions(root, files) {
    const format = select([["png", "PNG"], ["jpeg", "JPEG"]], "png");
    const dpi = select([["72", "72 dpi (screen)"], ["150", "150 dpi (good)"], ["300", "300 dpi (print)"]], "150");
    const which = select([["all", "All pages"], ["ranges", "Only these pages"]], "all");
    const ranges = el("input", { type: "text", placeholder: "1, 3-5" });
    const rangesField = field("Pages", ranges); rangesField.hidden = true;
    which.addEventListener("change", () => { rangesField.hidden = which.value !== "ranges"; });
    const info = el("div", { class: "stat", text: "Counting pages…" });
    const picker = el("div", { hidden: true });
    which.addEventListener("change", () => { picker.hidden = which.value !== "ranges"; });
    root.append(el("div", { class: "row" }, [field("Format", format), field("Resolution", dpi), field("Apply to", which), rangesField]), info, picker);
    pageCount(files[0]).then((n) => { info.textContent = `${files[0].name}: ${plural(n, "page")}`; }).catch((err) => { info.textContent = err.message; });
    closeDocs(); pagePicker(picker, files[0], ranges);
    this.opts = { format, dpi, which, ranges };
  },
  async run(files, _root, progress) {
    const o = this.opts;
    const file = files[0];
    const total = await pageCount(file);
    const indices = o.which.value === "all" ? null : parseRanges(o.ranges.value, total);
    const mime = o.format.value === "png" ? "image/png" : "image/jpeg";
    const pad = String(total).length;
    const out = [];
    await renderPages(file, Number(o.dpi.value) / 72, indices, async (canvas, n) => {
      out.push({ name: `${baseName(file.name)}-${String(n).padStart(pad, "0")}.${o.format.value === "png" ? "png" : "jpg"}`, blob: await toBlob(canvas, mime, 0.9), note: `${canvas.width} × ${canvas.height}` });
    }, progress);
    return out;
  },
};

// ---------- compress pdf ----------

// Picture quality steps for the smart mode: the long side in pixels and the JPEG quality. A page is about 8 × 11 in,
// so 1700 px is roughly 150 dpi for a full-page scan.
const SHRINK = { high: [2400, 0.82], medium: [1700, 0.7], low: [1200, 0.58], lowest: [850, 0.45] };
const SHRINK_ORDER = ["high", "medium", "low", "lowest"];
const SHRINK_LABEL = { high: "High quality", medium: "Balanced", low: "Small file", lowest: "Smallest file" };

/**
 * Re-encode the pictures inside a PDF as JPEGs at a lower resolution and quality, in place: JPEGs, and grey or RGB
 * pictures kept without loss (a PNG scan, a screenshot). Text, fonts and vector drawings are not touched.
 * Returns how many pictures got smaller and how many were worth trying.
 */
async function shrinkImages(doc, fileSize, maxSide, quality, gray, onImage) {
  const { PDFRawStream, PDFArray, PDFNumber } = PDFLib;
  const N = (k) => PDFName.of(k);
  const images = [];
  // A picture used as another picture's soft mask must stay a one-channel image.
  const masks = new Set();
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    const m = obj instanceof PDFRawStream ? obj.dict.get(N("SMask")) : null;
    if (m instanceof PDFRef) masks.add(m.tag);
  }
  // Colour spaces a browser brings back faithfully as RGB. CMYK and spot colours would shift or invert.
  const plainColour = (cs) => {
    if (!cs) return true;
    if (cs instanceof PDFName) return ["/DeviceRGB", "/DeviceGray", "/CalRGB", "/CalGray"].includes(String(cs));
    if (!(cs instanceof PDFArray)) return false;
    const kind = String(cs.lookup(0));
    if (kind === "/CalRGB" || kind === "/CalGray") return true;
    if (kind !== "/ICCBased") return false;
    const profile = cs.lookup(1), n = profile?.dict?.lookup(N("N"));
    return [1, 3].includes(n?.asNumber?.());
  };
  const channelsOf = (cs) => {
    const kind = String(cs instanceof PDFArray ? cs.lookup(0) : cs ?? "");
    if (kind === "/ICCBased") return cs.lookup(1).dict.lookup(N("N")).asNumber();
    return { "/DeviceRGB": 3, "/CalRGB": 3, "/DeviceGray": 1, "/CalGray": 1 }[kind] || 0;
  };
  const num = (dict, key, or) => dict?.lookup(N(key))?.asNumber?.() ?? or;
  /** A picture kept without loss → ImageBitmap; null when it is not plain 8-bit grey or RGB. */
  const losslessBitmap = async (dict, contents) => {
    const w = num(dict, "Width", 0), h = num(dict, "Height", 0), channels = channelsOf(dict.lookup(N("ColorSpace")));
    if (!channels || !w || !h || w * h > 60_000_000) return null;
    let parms = dict.lookup(N("DecodeParms"));
    if (parms instanceof PDFArray) parms = parms.lookup(0);
    // The rows are described a second time there; a picture that is described in another way stays as it is.
    const predictor = num(parms, "Predictor", 1);
    if (predictor > 1 && (num(parms, "Colors", 1) !== channels || num(parms, "Columns", 1) !== w || num(parms, "BitsPerComponent", 8) !== 8)) return null;
    const px = toRgba(unpredict(await inflate(contents), predictor, channels, w), channels, w, h);
    return px && createImageBitmap(new ImageData(px, w, h));
  };
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream) || obj.dict.get(N("Subtype")) !== N("Image")) continue;
    if (masks.has(ref.tag) || !plainColour(obj.dict.lookup(N("ColorSpace")))) continue;
    const filter = obj.dict.lookup(N("Filter"));
    const filters = filter instanceof PDFArray ? filter.asArray().map(String) : filter ? [String(filter)] : [];
    const lossless = filters[0] === "/FlateDecode";
    // Masks, colour-key masks and inverted pictures would come out wrong after re-encoding.
    if (filters.length !== 1 || !(lossless || filters[0] === "/DCTDecode")) continue;
    if (lossless && (num(obj.dict, "BitsPerComponent", 8) !== 8 || !channelsOf(obj.dict.lookup(N("ColorSpace"))))) continue;
    if (obj.dict.has(N("ImageMask")) || obj.dict.has(N("Decode")) || obj.dict.lookup(N("Mask")) instanceof PDFArray) continue;
    if (obj.contents.length < 2_000) continue;
    images.push([obj, lossless]);
  }
  // Icons and logos are not worth touching, unless small pictures are a good part of the file.
  const small = images.filter(([obj]) => obj.contents.length < 20_000);
  if (small.reduce((sum, [obj]) => sum + obj.contents.length, 0) < fileSize * 0.2) for (const item of small) images.splice(images.indexOf(item), 1);
  let shrunk = 0;
  for (const [n, [obj, lossless]] of images.entries()) {
    await onImage?.(n, images.length);
    let bmp;
    // Without its EXIF block: PDF viewers ignore the Orientation tag, the browser would apply it and turn the picture.
    try { bmp = lossless ? await losslessBitmap(obj.dict, obj.contents) : await createImageBitmap(new Blob([bareJpeg(obj.contents)], { type: "image/jpeg" })); } catch (_) { continue; }
    if (!bmp) continue;
    const k = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
    const g = c.getContext("2d");
    g.imageSmoothingQuality = "high";
    if (gray) g.filter = "grayscale(1)";
    g.drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close();
    const bytes = new Uint8Array(await (await toBlob(c, "image/jpeg", quality)).arrayBuffer());
    // Not worth the quality loss. A drawing or a screenshot packs well without loss, so a JPEG has to win by more there.
    if (bytes.length > obj.contents.length * (lossless ? 0.6 : 0.9)) continue;
    obj.contents = bytes;
    obj.dict.set(N("Width"), PDFNumber.of(c.width));
    obj.dict.set(N("Height"), PDFNumber.of(c.height));
    obj.dict.set(N("ColorSpace"), N("DeviceRGB")); // the browser hands back RGB whatever went in (grey, CMYK)
    obj.dict.set(N("BitsPerComponent"), PDFNumber.of(8));
    obj.dict.set(N("Filter"), N("DCTDecode"));
    obj.dict.delete(N("DecodeParms"));
    shrunk++;
  }
  return { shrunk, candidates: images.length };
}

/**
 * Empty the letter shapes that a document never shows out of its embedded TrueType fonts. To be on the safe side a font
 * keeps every code found in any text of the document, not only in its own, and anything unusual (a form that can still
 * be filled in, an unknown encoding, a stream that does not parse) leaves the font alone. Returns how many got smaller.
 */
function shrinkFonts(doc) {
  const { PDFRawStream } = PDFLib;
  const N = (k) => PDFName.of(k), ctx = doc.context;
  const form = ctx.lookup(doc.catalog.get(N("AcroForm")));
  if (form instanceof PDFDict && (form.has(N("XFA")) || ctx.lookup(form.get(N("Fields")))?.size?.())) return 0;
  const users = new Map(); // font file tag → { ref, fonts: [{ font, child, descriptor }], strange }
  const content = new Set(), streams = (v) => {
    const o = ctx.lookup(v);
    if (o instanceof PDFStream) content.add(o);
    else if (o instanceof PDFArray) o.asArray().forEach(streams);
    else if (o instanceof PDFDict) o.values().forEach(streams);
  };
  const known = (ref, item) => {
    if (!users.has(ref.tag)) users.set(ref.tag, { ref, fonts: [], strange: false });
    if (item) users.get(ref.tag).fonts.push(item); else users.get(ref.tag).strange = true;
  };
  const claimed = new Set(), descriptors = [];
  const walk = (o) => {
    if (o instanceof PDFArray) return o.asArray().forEach(walk);
    if (o instanceof PDFStream) {
      if (String(o.dict.get(N("Subtype"))) === "/Form" || o.dict.has(N("PatternType"))) content.add(o);
      return walk(o.dict);
    }
    if (!(o instanceof PDFDict)) return undefined;
    if (String(o.get(N("Type"))) === "/Page") streams(o.get(N("Contents")));
    if (o.has(N("AP"))) streams(o.get(N("AP")));
    if (o.has(N("CharProcs"))) streams(o.get(N("CharProcs")));
    if (o.get(N("FontFile2")) instanceof PDFRef) descriptors.push(o);
    const kind = String(o.lookup(N("Subtype")));
    if (kind === "/Type0" || kind === "/TrueType") {
      const child = kind === "/Type0" ? ctx.lookup(ctx.lookup(o.get(N("DescendantFonts")))?.get?.(0)) : o;
      const descriptor = child instanceof PDFDict ? ctx.lookup(child.get(N("FontDescriptor"))) : null;
      const file = descriptor instanceof PDFDict ? descriptor.get(N("FontFile2")) : null;
      if (file instanceof PDFRef) { claimed.add(descriptor); known(file, { font: o, child, descriptor, wide: kind === "/Type0" }); }
    }
    return o.values().forEach(walk);
  };
  for (const [, o] of ctx.enumerateIndirectObjects()) walk(o);
  for (const d of descriptors) if (!claimed.has(d)) known(d.get(N("FontFile2")), null);
  if (!users.size) return 0;

  const decode = (o) => (o instanceof PDFRawStream ? PDFLib.decodePDFRawStream(o).decode() : o.getUnencodedContents?.() ?? o.getContents());
  const codes = new Set(), singles = new Set();
  for (const o of content) {
    const strings = stringsIn(decode(o));
    if (!strings) return 0;
    for (const s of strings) {
      for (const b of s) singles.add(b);
      for (let i = 0; i + 1 < s.length; i += 2) codes.add(s[i] * 256 + s[i + 1]);
    }
  }
  let shrunk = 0;
  for (const { ref, fonts, strange } of users.values()) {
    const old = ctx.lookup(ref);
    if (strange || !(old instanceof PDFRawStream) || old.contents.length < 8_000) continue;
    const bytes = decode(old), keep = new Set();
    const sure = fonts.every(({ font, child, wide }) => {
      const encoding = font.lookup(N("Encoding"));
      if (!wide) {
        if (encoding instanceof PDFDict && encoding.has(N("Differences"))) return false;
        const glyphs = simpleGlyphs(bytes, singles, String(encoding instanceof PDFDict ? encoding.lookup(N("BaseEncoding")) : encoding) === "/MacRomanEncoding");
        glyphs?.forEach((g) => keep.add(g));
        return !!glyphs;
      }
      if (!["/Identity-H", "/Identity-V"].includes(String(encoding))) return false;
      const map = child.lookup(N("CIDToGIDMap"));
      if (map instanceof PDFStream) {
        const m = decode(map);
        for (const c of codes) if (2 * c + 1 < m.length) keep.add(m[2 * c] * 256 + m[2 * c + 1]);
      } else for (const c of codes) keep.add(c);
      return true;
    });
    const small = sure && subsetGlyphs(bytes, keep);
    if (!small) continue;
    const stream = ctx.flateStream(small, { Length1: small.length });
    if (stream.contents.length > old.contents.length * 0.9) continue;
    ctx.assign(ref, stream);
    // A font with letters missing says so in its name: six capitals and a plus.
    const tag = Array.from({ length: 6 }, (_, i) => String.fromCharCode(65 + (Math.floor(ref.objectNumber / 26 ** i) % 26))).join("");
    for (const { font, child, descriptor } of fonts) for (const [dict, key] of [[font, "BaseFont"], [child, "BaseFont"], [descriptor, "FontName"]]) {
      const name = dict.lookup(N(key));
      if (name instanceof PDFName && !/^[A-Z]{6}\+/.test(name.decodeText())) dict.set(N(key), PDFName.of(`${tag}+${name.decodeText()}`));
    }
    shrunk++;
  }
  return shrunk;
}

/** Every page as a JPEG at `dpi`: the last resort, text stops being text. `paint(canvas)` may draw over each page first. */
async function rasterisePdf(file, dpi, quality, gray, progress, paint) {
  const doc = await PDFDocument.create();
  await renderPages(file, dpi / 72, null, async (canvas, _n, wPt, hPt) => {
    if (gray) {
      const ctx = canvas.getContext("2d");
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const d = img.data;
      for (let i = 0; i < d.length; i += 4) { const y = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; d[i] = d[i + 1] = d[i + 2] = y; }
      ctx.putImageData(img, 0, 0);
    }
    paint?.(canvas);
    const jpg = await doc.embedJpg(await (await toBlob(canvas, "image/jpeg", quality)).arrayBuffer());
    doc.addPage([wPt, hPt]).drawImage(jpg, { x: 0, y: 0, width: wPt, height: hPt });
  }, progress);
  return pdfBlob(await doc.save());
}

/**
 * Smart compression of one PDF file: pictures are shrunk level by level (from `level` down) until the result fits
 * `limit` bytes (0 = no limit, one pass). If pictures alone cannot get there, the pages are rasterised, but only when
 * that really fits. Returns { blob, level, pictures, fits }; level is "render" when pages became pictures.
 */
async function fitPdf(file, { level = "medium", limit = 0, gray = false }, tick) {
  const start = Math.max(0, SHRINK_ORDER.indexOf(level));
  let best = null, pictures = 0, used = level;
  // Each step starts again from the original, so quality is lost only once.
  for (const lv of SHRINK_ORDER.slice(start)) {
    await tick?.(t(SHRINK_LABEL[lv]));
    const doc = await loadPdf(file);
    const { shrunk, candidates } = await shrinkImages(doc, file.size, ...SHRINK[lv], gray);
    stripMetadata(doc);
    try { shrinkFonts(doc); } catch (err) { console.warn("Fonts left as they are:", err); }
    const blob = pdfBlob(await doc.save({ useObjectStreams: true, updateMetadata: false }));
    if (!best || blob.size < best.size) { best = blob; used = lv; pictures = shrunk; }
    // a gentle level may shrink nothing where a stronger one would, so only a file without pictures ends the search
    if (!limit || blob.size <= limit || !candidates) break;
  }
  if (limit && best.size > limit) {
    // Pictures alone were not enough (a scan saved without JPEG, or mostly vector art): rasterise as a last resort,
    // but only when that really gets under the limit. Otherwise the text is worth more than a few saved percent.
    for (const [dpi, q] of [[110, 0.6], [85, 0.5], [60, 0.4]]) {
      await tick?.(`${dpi} dpi`);
      const blob = await rasterisePdf(file, dpi, q, gray);
      if (blob.size <= limit) { best = blob; used = "render"; break; }
    }
  }
  return { blob: best, level: used, pictures, fits: !limit || best.size <= limit };
}

const compressPdfTool = {
  id: "pdf-compress",
  title: "Compress PDF",
  description: "Make a PDF smaller. Smart mode shrinks the pictures inside and keeps the text selectable; it can aim for a size limit, such as 5 MB for an upload form. Re-render mode turns every page into a picture, for scans that will not shrink otherwise.",
  keywords: ["reduce size", "smaller", "shrink", "optimise", "optimize", "mb", "upload limit", "email", "зменшити", "стиснути", "розмір"],
  accept: "application/pdf,.pdf",
  hint: "One or more PDF files",
  runLabel: "Compress",
  renderOptions(root, files) {
    const mode = select([["smart", "Smart: shrink pictures, keep the text"], ["lossless", "Lossless: compact structure, drop metadata"], ["render", "Re-render pages as JPEG (for scans)"]], "smart");
    const level = select([["high", "High quality"], ["medium", "Balanced"], ["low", "Small file"], ["lowest", "Smallest file"]], "medium");
    const target = number("", { min: 0.1, step: "0.1", placeholder: "no limit" });
    const dpi = select([["72", "72 dpi (smallest)"], ["100", "100 dpi"], ["150", "150 dpi (balanced)"], ["200", "200 dpi"]], "100");
    const quality = el("input", { type: "range", min: 20, max: 95, value: 60 });
    const qLabel = el("span", { class: "stat", text: "60" });
    quality.addEventListener("input", () => { qLabel.textContent = quality.value; });
    const gray = checkbox("Convert to grayscale", false);
    const smartRow = el("div", { class: "row" }, [field("Picture quality", level), field("Fit into (MB)", target, "Optional: quality goes down step by step until the file fits")]);
    const renderRow = el("div", { class: "row", hidden: true }, [field("Resolution", dpi), field("JPEG quality", el("div", { class: "row" }, [quality, qLabel]))]);
    const sync = () => { smartRow.hidden = mode.value !== "smart"; renderRow.hidden = mode.value !== "render"; gray.label.hidden = mode.value === "lossless"; };
    mode.addEventListener("change", sync);
    root.append(
      el("div", { class: "row" }, [field("Mode", mode), gray.label]),
      smartRow, renderRow,
      el("div", { class: "stat", text: t("{files}, {size} total", { files: plural(files.length, "file"), size: formatBytes(files.reduce((s, f) => s + f.size, 0)) }) }),
    );
    this.opts = { mode, level, target, dpi, quality, gray, sync };
    setTimeout(sync, 0); // after the remembered options are restored
  },
  async run(files, _root, progress) {
    const o = this.opts;
    const out = [];
    const gray = o.gray.input.checked;
    const saved = (blob, file) => `−${Math.min(99, Math.round((1 - blob.size / file.size) * 100))}% (${t("was {size}", { size: formatBytes(file.size) })})`;
    for (const file of files) {
      if (o.mode.value === "lossless") {
        await progress?.tick(file.name);
        const doc = await loadPdf(file);
        stripMetadata(doc);
        const blob = pdfBlob(await doc.save({ useObjectStreams: true, updateMetadata: false }));
        if (blob.size >= file.size) out.push({ name: file.name, blob: file, note: "already compact: kept as is" });
        else out.push({ name: `${baseName(file.name)}-compressed.pdf`, blob, note: `${saved(blob, file)} · ${t("text kept")}` });
        continue;
      }
      if (o.mode.value === "smart") {
        const limit = (Number(o.target.value) || 0) * 1024 * 1024;
        const { blob: best, level: usedLevel, pictures } = await fitPdf(file, { level: o.level.value, limit, gray }, (step) => progress?.tick(`${file.name} · ${step}`));
        if (best.size >= file.size) { out.push({ name: file.name, blob: file, note: "already compact: kept as is" }); continue; }
        const how = usedLevel === "render" ? t("pages turned into pictures to fit") : pictures ? t("{n} pictures shrunk, text kept", { n: pictures }) : t("no pictures to shrink, text kept");
        const fits = limit ? (best.size <= limit ? "" : ` · ${t("still over {limit}", { limit: formatBytes(limit) })}`) : "";
        out.push({ name: `${baseName(file.name)}-compressed.pdf`, blob: best, note: `${saved(best, file)} · ${how}${fits}` });
        continue;
      }
      const blob = await rasterisePdf(file, Number(o.dpi.value), Number(o.quality.value) / 100, gray, progress);
      if (blob.size >= file.size) {
        // Text and vector PDFs are already compact; rasterising them only makes them bigger (and the text unselectable).
        out.push({ name: file.name, blob: file, note: t("kept as is: re-rendering would make it {k}× bigger", { k: (blob.size / file.size).toFixed(1) }) });
        continue;
      }
      out.push({ name: `${baseName(file.name)}-compressed.pdf`, blob, note: saved(blob, file) });
    }
    return out;
  },
};

// ---------- delete pages ----------

const deletePagesTool = {
  id: "pdf-delete-pages",
  title: "Delete PDF pages",
  description: "Remove the pages you list and keep everything else.",
  accept: "application/pdf,.pdf",
  multiple: false,
  hint: "One PDF file",
  runLabel: "Delete pages",
  renderOptions(root, files) {
    const ranges = el("input", { type: "text", placeholder: "2, 5-7" });
    const info = el("div", { class: "stat", text: "Counting pages…" });
    const picker = el("div");
    root.append(el("div", { class: "row" }, [field("Pages to delete", ranges)]), info, picker);
    pageCount(files[0]).then((n) => { info.textContent = `${files[0].name}: ${plural(n, "page")}`; }).catch((err) => { info.textContent = err.message; });
    closeDocs(); pagePicker(picker, files[0], ranges);
    this.opts = { ranges };
  },
  async run(files) {
    const doc = await loadPdf(files[0]);
    const total = doc.getPageCount();
    const indices = parseRanges(this.opts.ranges.value, total);
    if (indices.length >= total) throw new Error("You cannot delete every page");
    // a deleted page must not stay in the file: empty it, drop the form fields that lived on it, then sweep
    const victims = indices.map((i) => doc.getPage(i)), gone = new Set();
    const stays = annotsShown(doc, doc.getPageIndices().filter((i) => !indices.includes(i)));
    const notes = victims.flatMap((page) => annotsOf(page)).filter(([, d]) => !stays.has(d));
    for (const [ref] of notes) if (ref instanceof PDFRef) gone.add(ref.tag);
    for (const i of [...indices].sort((a, b) => b - a)) doc.removePage(i);
    for (const page of victims) gutPage(page.node);
    pruneFields(doc, gone);
    emptyAnnots(doc.context, notes.map(([, d]) => d));
    if (gone.size) doc.context.lookup(doc.catalog.get(N("AcroForm")))?.delete?.(N("XFA")); // a second copy of all form values
    const sure = sweepPdf(doc);
    return [{ name: `${baseName(files[0].name)}-edited.pdf`, blob: pdfBlob(await doc.save()), note: t("{n} of {total} pages kept", { n: doc.getPageCount(), total }) + (sure ? "" : ` · ${t("parts of the deleted pages may still be inside")}`) }];
  },
};

// ---------- reorder pages ----------

const reorderTool = {
  id: "pdf-reorder",
  title: "Organise pages",
  description: "Every page of one or several PDFs on one board: drag pages into a new order, rotate or drop single ones, then save it all as one PDF.",
  keywords: ["reorder", "rearrange", "organize", "organise", "sort pages", "move pages", "rotate page", "delete page", "combine", "arrange", "упорядкувати", "переставити", "порядок сторінок"],
  accept: "application/pdf,.pdf",
  orderable: true,
  hint: "One or more PDF files",
  runLabel: "Save PDF",
  renderOptions(root, files) {
    // Pages keep their place, rotation and dropped state when another file is added or one is removed.
    const kept = (this.state?.pages || []).filter((p) => files.includes(p.file));
    const st = { pages: kept, files };
    this.state = st;
    const info = el("div", { class: "stat", text: "Loading pages…" });
    const grid = el("div", { class: "pages", role: "list" });
    const original = () => files.flatMap((f) => st.pages.filter((p) => p.file === f).sort((a, b) => a.i - b.i));
    const bar = el("div", { class: "actions" }, [
      el("button", { type: "button", text: "Reverse pages", onclick: () => { st.pages.reverse(); paint(); } }),
      el("button", { type: "button", text: "Rotate all ↻", onclick: () => { for (const p of st.pages) p.rot = (p.rot + 90) % 360; paint(); } }),
      el("button", { type: "button", text: "Reset", onclick: () => { st.pages = original(); for (const p of st.pages) { p.rot = 0; p.removed = false; } paint(); } }),
      info,
    ]);
    root.append(bar, grid);
    const letter = (f) => String.fromCharCode(65 + (files.indexOf(f) % 26));
    const paint = () => {
      grid.replaceChildren(...st.pages.map((p) => p.tile).filter(Boolean));
      st.pages.forEach((p, pos) => {
        if (!p.tile) return;
        p.tile.classList.toggle("removed", !!p.removed);
        p.tile.style.setProperty("--rot", `${p.rot}deg`);
        p.tile.classList.toggle("sideways", p.rot % 180 !== 0);
        const was = files.length > 1 ? `${letter(p.file)}${p.i + 1}` : t("was {name}", { name: p.i + 1 });
        p.tile.querySelector(".page-n").textContent = p.removed ? was : files.length > 1 ? `${pos + 1} · ${was}` : `${pos + 1} (${was})`;
      });
      const live = st.pages.filter((p) => !p.removed).length;
      info.textContent = t("{pages} kept of {total}. Drag to reorder, ✕ to drop a page.", { pages: plural(live, "page"), total: st.pages.length });
    };
    let from = null;
    const wire = (p) => {
      const tile = p.tile;
      tile.setAttribute("draggable", "true");
      tile.setAttribute("role", "listitem");
      tile.title = `${p.file.name}, ${t("page {n}", { n: p.i + 1 })}`;
      tile.append(
        el("button", { type: "button", class: "icon mini", text: "✕", title: "Drop this page", onclick: (e) => { e.stopPropagation(); p.removed = !p.removed; paint(); } }),
        el("button", { type: "button", class: "icon mini rot", text: "↻", title: "Rotate this page", onclick: (e) => { e.stopPropagation(); p.rot = (p.rot + 90) % 360; paint(); } }),
      );
      tile.addEventListener("click", () => { if (p.removed) { p.removed = false; paint(); } });
      tile.addEventListener("dragstart", (e) => { from = p; e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", "page"); tile.classList.add("dragging"); });
      tile.addEventListener("dragend", () => { from = null; tile.classList.remove("dragging"); grid.querySelectorAll(".drop-before, .drop-after").forEach((n) => n.classList.remove("drop-before", "drop-after")); });
      tile.addEventListener("dragover", (e) => {
        if (!from || from === p) return;
        e.preventDefault(); e.dataTransfer.dropEffect = "move";
        const after = e.clientX > tile.getBoundingClientRect().left + tile.offsetWidth / 2;
        tile.classList.toggle("drop-after", after); tile.classList.toggle("drop-before", !after);
      });
      tile.addEventListener("dragleave", () => tile.classList.remove("drop-before", "drop-after"));
      tile.addEventListener("drop", (e) => {
        if (!from || from === p) return;
        e.preventDefault(); e.stopPropagation();
        const after = e.clientX > tile.getBoundingClientRect().left + tile.offsetWidth / 2;
        const moved = from;
        st.pages.splice(st.pages.indexOf(moved), 1);
        st.pages.splice(st.pages.indexOf(p) + (after ? 1 : 0), 0, moved);
        from = null; paint();
      });
    };
    closeDocs();
    const token = (this.token = {});
    this.loading = (async () => {
      for (const file of files) {
        const doc = await openDoc(file);
        if (this.token !== token) return; // the file list changed while this one was opening: a newer render took over
        const mine = st.pages.filter((p) => p.file === file);
        if (!mine.length) for (let i = 0; i < doc.numPages; i++) { const p = { file, i, rot: 0, removed: false }; st.pages.push(p); mine.push(p); }
        const byIndex = [...mine].sort((a, b) => a.i - b.i);
        const tiles = pageTiles(doc, grid, byIndex.map((p) => p.i), 104, true);
        byIndex.forEach((p, k) => { p.tile = tiles[k]; wire(p); });
        paint();
      }
    })();
    this.loading.catch((err) => { info.textContent = err.message; });
  },
  async run(files) {
    await this.loading; // pressed before the pages were listed: wait for them
    const st = this.state;
    const keep = st.pages.filter((p) => !p.removed);
    if (!keep.length) throw new Error("Keep at least one page");
    const doc = await PDFDocument.create();
    const copies = new Map(); // page object → its copy in the new document
    for (const file of files) {
      const mine = keep.filter((p) => p.file === file);
      if (!mine.length) continue;
      const src = await loadPdf(file);
      const pages = await doc.copyPages(src, mine.map((p) => p.i));
      mine.forEach((p, k) => copies.set(p, pages[k]));
    }
    for (const p of keep) {
      const page = copies.get(p);
      if (p.rot) page.setRotation(degrees((page.getRotation().angle + p.rot) % 360));
      doc.addPage(page);
    }
    sweepPdf(doc);
    const unchanged = files.length === 1 && keep.length === st.pages.length && keep.every((p, k) => p.i === k && !p.rot);
    const name = files.length === 1 ? `${baseName(files[0].name)}-reordered.pdf` : "organised.pdf";
    return [{ name, blob: pdfBlob(await doc.save()), note: unchanged ? "same order as the original" : `${plural(keep.length, "page")}, ${t("new order")}` }];
  },
};

// ---------- page numbers ----------

const pageNumbersTool = {
  id: "pdf-page-numbers",
  title: "Add page numbers",
  description: "Stamp page numbers in the header or footer of every page.",
  accept: "application/pdf,.pdf",
  hint: "One or more PDF files",
  runLabel: "Add numbers",
  renderOptions(root) {
    const position = select([["bottom-center", "Bottom centre"], ["bottom-right", "Bottom right"], ["bottom-left", "Bottom left"], ["top-center", "Top centre"], ["top-right", "Top right"], ["top-left", "Top left"]], "bottom-center");
    const format = select([["{n}", "1, 2, 3"], ["{n} / {total}", "1 / 10"], [t("Page {n}"), "Page 1"], [t("Page {n} of {total}"), "Page 1 of 10"], ["- {n} -", "- 1 -"]], "{n}");
    const size = number(11, { min: 6, max: 48 });
    const start = number(1, { min: 0 });
    const margin = number(28, { min: 4, max: 200 });
    root.append(el("div", { class: "row" }, [field("Position", position), field("Format", format), field("Font size", size), field("Start at", start), field("Margin (pt)", margin)]));
    this.opts = { position, format, size, start, margin };
  },
  async run(files, _root, progress) {
    const o = this.opts;
    const out = [];
    for (const file of files) {
      await progress?.tick(file.name);
      const doc = await loadPdf(file);
      const font = await fontFor(doc, o.format.value, false);
      const pages = doc.getPages();
      const sz = Number(o.size.value) || 11, m = Number(o.margin.value) || 28, startAt = Number(o.start.value) || 0;
      const [vert, horiz] = o.position.value.split("-");
      pages.forEach((page, i) => {
        const label = o.format.value.replace("{n}", String(i + startAt)).replace("{total}", String(pages.length));
        const view = pageView(page), { width, height } = view;
        const tw = font.widthOfTextAtSize(label, sz);
        const x = horiz === "left" ? m : horiz === "center" ? (width - tw) / 2 : width - m - tw;
        const y = vert === "top" ? height - m : m;
        page.drawText(label, { ...view.at(x, y), size: sz, font, color: rgb(0.2, 0.2, 0.2), rotate: degrees(view.angle) });
      });
      out.push({ name: `${baseName(file.name)}-numbered.pdf`, blob: pdfBlob(await doc.save()), note: plural(pages.length, "page") });
    }
    return out;
  },
};

// ---------- watermark pdf ----------

const watermarkPdfTool = {
  id: "pdf-watermark",
  title: "Watermark PDF",
  description: "Put a diagonal text watermark such as DRAFT or CONFIDENTIAL across every page.",
  accept: "application/pdf,.pdf",
  hint: "One or more PDF files",
  runLabel: "Add watermark",
  renderOptions(root) {
    const text = el("input", { type: "text", value: "CONFIDENTIAL" });
    const size = number(60, { min: 8, max: 300 });
    const opacity = el("input", { type: "range", min: 5, max: 100, value: 25 });
    const oLabel = el("span", { class: "stat", text: "25%" });
    opacity.addEventListener("input", () => { oLabel.textContent = `${opacity.value}%`; });
    const angle = select([["45", "Diagonal (45°)"], ["0", "Horizontal"], ["90", "Vertical"]], "45");
    const color = el("input", { type: "color", value: "#d33a3a" });
    root.append(el("div", { class: "row" }, [field("Text", text), field("Font size", size), field("Opacity", el("div", { class: "row" }, [opacity, oLabel])), field("Angle", angle), field("Colour", color)]));
    this.opts = { text, size, opacity, angle, color };
  },
  async run(files, _root, progress) {
    const o = this.opts;
    const label = o.text.value.trim();
    if (!label) throw new Error("Enter the watermark text");
    const hex = o.color.value;
    const color = rgb(parseInt(hex.slice(1, 3), 16) / 255, parseInt(hex.slice(3, 5), 16) / 255, parseInt(hex.slice(5, 7), 16) / 255);
    const out = [];
    for (const file of files) {
      await progress?.tick(file.name);
      const doc = await loadPdf(file);
      const font = await fontFor(doc, label, true);
      const sz = Number(o.size.value) || 60;
      const theta = (Number(o.angle.value) * Math.PI) / 180;
      const tw = font.widthOfTextAtSize(label, sz), th = sz * 0.72;
      for (const page of doc.getPages()) {
        const view = pageView(page), { width, height } = view;
        // Centre the rotated text box on the page: rotate the box centre about the text origin.
        const x = width / 2 - ((tw / 2) * Math.cos(theta) - (th / 2) * Math.sin(theta));
        const y = height / 2 - ((tw / 2) * Math.sin(theta) + (th / 2) * Math.cos(theta));
        page.drawText(label, { ...view.at(x, y), size: sz, font, color, opacity: Number(o.opacity.value) / 100, rotate: degrees(Number(o.angle.value) + view.angle) });
      }
      out.push({ name: `${baseName(file.name)}-watermarked.pdf`, blob: pdfBlob(await doc.save()), note: plural(doc.getPageCount(), "page") });
    }
    return out;
  },
};

// ---------- metadata ----------

/** A picture stored as a plain JPEG file: it may still carry the camera's EXIF block with the place. */
const jpegInside = (obj) => {
  if (!(obj instanceof PDFLib.PDFRawStream)) return null;
  const f = obj.dict.lookup(N("Filter")), list = f instanceof PDFArray ? f.asArray().map((x) => obj.dict.context.lookup(x)) : [f];
  if (list.at(-1) !== N("DCTDecode")) return null;
  if (list.length === 1) return obj.contents;
  try { // packed once more, for example as text
    const dict = obj.dict.context.obj({});
    dict.set(N("Filter"), obj.dict.context.obj(list.slice(0, -1)));
    const bytes = PDFLib.decodePDFRawStream(PDFLib.PDFRawStream.of(dict, obj.contents)).decode();
    return bytes[0] === 0xff && bytes[1] === 0xd8 ? bytes : null;
  } catch (_) { return null; }
};

/** Deletes the Info dictionary entries (Title, Author, Producer, dates…), the XMP stream, metadata inside pictures, page thumbnails and private data of other programs. Returns what was removed. */
function stripMetadata(doc) {
  const removed = [];
  const ref = doc.context.trailerInfo.Info;
  const info = ref ? doc.context.lookup(ref) : null;
  if (info instanceof PDFDict) {
    for (const key of [...info.keys()]) { removed.push(key.decodeText()); info.delete(key); }
  }
  // XMP packets: the document's own and the ones attached to pages, pictures and fonts. Deleting the key alone is not
  // enough, the stream would still be written, so the objects go too.
  let xmp = false;
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    const dict = obj instanceof PDFStream ? obj.dict : obj instanceof PDFDict ? obj : null;
    if (!dict) continue;
    if (dict.has(N("Metadata"))) { dict.delete(N("Metadata")); xmp = true; }
    if (obj instanceof PDFStream && dict.get(N("Type")) === N("Metadata")) { doc.context.delete(ref); xmp = true; }
  }
  if (xmp) removed.push("XMP");
  let pictures = false, thumbs = false, piece = false;
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    const dict = obj instanceof PDFStream ? obj.dict : obj instanceof PDFDict ? obj : null;
    if (!dict) continue;
    if (dict.has(N("PieceInfo"))) { dict.delete(N("PieceInfo")); dict.delete(N("LastModified")); piece = true; }
    if (dict.get(N("Type")) === N("Page") && dict.has(N("Thumb"))) { dict.delete(N("Thumb")); thumbs = true; }
    const jpg = jpegInside(obj);
    if (jpg) {
      const bare = bareJpeg(jpg); // without the orientation too: PDF viewers ignore it
      if (bare.length < jpg.length) {
        obj.contents = bare; pictures = true;
        const parms = dict.lookup(N("DecodeParms")), last = parms instanceof PDFArray ? parms.lookup(parms.size() - 1) : null;
        dict.set(N("Filter"), N("DCTDecode"));
        if (last instanceof PDFDict) dict.set(N("DecodeParms"), last); else if (parms instanceof PDFArray) dict.delete(N("DecodeParms"));
      }
    }
  }
  if (pictures) removed.push(t("data inside pictures"));
  if (thumbs) removed.push(t("page thumbnails"));
  if (piece) removed.push(t("private data of other programs"));
  dropOrphans(doc);
  return removed;
}

function infoRows(doc) {
  const fmt = (d) => (d instanceof Date && !isNaN(d) ? d.toISOString().slice(0, 16).replace("T", " ") : "");
  const rows = [
    ["Title", doc.getTitle()], ["Author", doc.getAuthor()], ["Subject", doc.getSubject()], ["Keywords", doc.getKeywords()],
    ["Created with", doc.getCreator()], ["Producer", doc.getProducer()],
    ["Created", fmt(doc.getCreationDate())], ["Modified", fmt(doc.getModificationDate())],
    ["XMP metadata", doc.catalog.has(PDFName.of("Metadata")) ? "present" : ""],
  ];
  return rows.filter(([, v]) => v);
}

const pdfMetadataTool = {
  id: "pdf-metadata",
  title: "Remove PDF metadata",
  description: "See and strip the document properties a PDF carries: title, author, software, creation and modification dates, keywords and the XMP block, plus camera data inside photos, page thumbnails and private data of other programs. Pages look the same.",
  accept: "application/pdf,.pdf",
  hint: "One or more PDF files",
  runLabel: "Remove metadata",
  renderOptions(root, files) {
    const box = el("div", { class: "stat", text: "Reading…" });
    root.append(box);
    (async () => {
      const blocks = [];
      for (const file of files.slice(0, 5)) {
        let rows;
        try { rows = infoRows(await loadPdf(file)); } catch (err) { rows = [["Error", err.message]]; }
        const table = el("table", { class: "meta" }, rows.map(([k, v]) => el("tr", {}, [el("th", { text: k }), el("td", { text: v })])));
        blocks.push(el("div", {}, [el("div", { class: "stat", text: file.name }), rows.length ? table : el("div", { class: "stat", text: "No metadata found." })]));
      }
      if (files.length > 5) blocks.push(el("div", { class: "stat", text: t("… and {n} more", { n: files.length - 5 }) }));
      box.replaceWith(el("div", { class: "options" }, blocks));
    })();
  },
  async run(files, _root, progress) {
    const out = [];
    for (const file of files) {
      await progress?.tick(file.name);
      const doc = await loadPdf(file);
      const removed = stripMetadata(doc);
      const blob = pdfBlob(await doc.save({ useObjectStreams: true, updateMetadata: false }));
      out.push({ name: `${baseName(file.name)}-clean.pdf`, blob, note: removed.length ? t("removed: {what}", { what: removed.join(", ") }) : "no metadata found" });
    }
    return out;
  },
};

// ---------- pdf to text ----------

const pdfToTextTool = {
  id: "pdf-to-text",
  title: "PDF to text",
  description: "Pull the text layer out of a PDF as plain text or Markdown. Scanned PDFs have no text layer; read those with Image to text (OCR).",
  accept: "application/pdf,.pdf",
  hint: "One or more PDF files",
  runLabel: "Extract text",
  noAutoDownload: true,
  renderOptions(root) {
    const format = select([["txt", "Plain text (.txt)"], ["md", "Markdown with a heading per page (.md)"]], "txt");
    const reflow = checkbox("Join wrapped lines into paragraphs", true);
    const output = el("textarea", { readonly: true, spellcheck: "false", placeholder: "Text appears here", rows: 14 });
    const outField = field("Text", output);
    outField.append(copyButton(() => output.value, "Copy text"));
    root.append(el("div", { class: "row" }, [field("Format", format), reflow.label]), outField);
    this.opts = { format, reflow, output };
  },
  async run(files, _root, progress) {
    const o = this.opts;
    const out = [];
    let preview = "";
    for (const file of files) {
      await progress?.tick(file.name);
      const data = new Uint8Array(await file.arrayBuffer());
      const doc = await pdfjsOpen(data);
      const pages = [];
      let chars = 0;
      try {
        for (let n = 1; n <= doc.numPages; n++) {
          const page = await doc.getPage(n);
          const tc = await page.getTextContent();
          const lines = [];
          let line = "";
          for (const item of tc.items) {
            line += item.str;
            if (item.hasEOL) { lines.push(line.trimEnd()); line = ""; }
          }
          if (line.trim()) lines.push(line.trimEnd());
          let text;
          if (o.reflow.input.checked) {
            // A line ending in sentence punctuation, or one much shorter than the page's typical line, ends a
            // paragraph; the rest are wrapped lines and get joined.
            const lengths = lines.map((l) => l.trim().length).filter(Boolean).sort((a, b) => a - b);
            const median = lengths[Math.floor(lengths.length / 2)] || 0;
            const paras = [];
            let cur = "";
            for (const l of lines) {
              const t = l.trim();
              if (!t) { if (cur) paras.push(cur); cur = ""; continue; }
              cur = cur ? `${cur} ${t}` : t;
              if (/[.!?:;]["')\]]?$/.test(t) || t.length < median * 0.6) { paras.push(cur); cur = ""; }
            }
            if (cur) paras.push(cur);
            text = paras.join("\n\n");
          } else text = lines.join("\n");
          chars += text.length;
          pages.push(o.format.value === "md" ? `## Page ${n}\n\n${text}` : text);
          page.cleanup();
        }
      } finally { await doc.destroy(); }
      const text = pages.join(o.format.value === "md" ? "\n\n" : "\n\n----\n\n") + "\n";
      const ext = o.format.value === "md" ? "md" : "txt";
      out.push({ name: `${baseName(file.name)}.${ext}`, blob: new Blob([text], { type: ext === "md" ? "text/markdown" : "text/plain" }), note: chars ? t("{pages}, {n} characters", { pages: plural(doc.numPages, "page"), n: chars.toLocaleString() }) : t("no text layer (scanned?)") });
      if (!preview) preview = text;
    }
    o.output.value = preview.length > 200_000 ? preview.slice(0, 200_000) + "\n…(preview cut, download for the full text)" : preview;
    return out;
  },
};

// ---------- crop pages ----------

const MM = 72 / 25.4;

const times = (m, n) => [m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3], m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3], m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5]];
/** The box around a box [x0, y0, x1, y1] after the matrix `m`. */
const around = (b, m) => {
  const xs = [], ys = [];
  for (const x of [b[0], b[2]]) for (const y of [b[1], b[3]]) { xs.push(x * m[0] + y * m[2] + m[4]); ys.push(x * m[1] + y * m[3] + m[5]); }
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};
const common = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
const back = (m) => { const d = m[0] * m[3] - m[1] * m[2]; return Math.abs(d) < 1e-12 ? null : [m[3] / d, -m[1] / d, -m[2] / d, m[0] / d, (m[2] * m[5] - m[3] * m[4]) / d, (m[1] * m[4] - m[0] * m[5]) / d]; };

/** What a content stream draws by name: [[name, matrix]]. */
function drawCalls(text) {
  const out = [], stack = [];
  let m = [1, 0, 0, 1, 0, 0], args = [], name = "";
  const word = /[^\s()<>[\]{}/%]+|\/[^\s()<>[\]{}/%]*|[()<>[\]{}%]/g;
  for (let k; (k = word.exec(text));) {
    const w = k[0], c = w[0];
    if (c === "(") { // a string, which may hold anything
      let i = word.lastIndex;
      for (let depth = 1; i < text.length && depth; i++) { const ch = text[i]; if (ch === "\\") i++; else if (ch === "(") depth++; else if (ch === ")") depth--; }
      word.lastIndex = i; args = [];
    } else if (c === "%") { const i = text.slice(word.lastIndex).search(/[\r\n]/); if (i < 0) break; word.lastIndex += i; }
    else if (c === "/") name = w.slice(1);
    else if (/^[-+.\d]/.test(w)) args.push(parseFloat(w));
    else {
      if (w === "q") stack.push(m); else if (w === "Q") m = stack.pop() || m;
      else if (w === "cm") { const v = args.slice(-6); if (v.length === 6 && v.every(Number.isFinite)) m = times(v, m); }
      else if (w === "Do") out.push([name, m]);
      else if (w === "ID") { const end = /\sEI(?=\s|$)/g; end.lastIndex = word.lastIndex; const e = end.exec(text); if (!e) break; word.lastIndex = end.lastIndex; }
      args = [];
    }
  }
  return out;
}

/**
 * The Form XObjects that several pages draw, page by page: Map of the form to { size, big, parts }. `parts` are the pieces
 * of it that the page shows, in the form's own units, or null when that can't be read; `big`: it is bigger than the page.
 */
function sharedForms(doc, pages) {
  const ctx = doc.context, dict = (o, key) => ctx.lookup(ctx.lookup(o)?.get?.(N(key)));
  const numbers = (o, n) => { const a = ctx.lookup(o), v = a instanceof PDFArray ? a.asArray().map((k) => ctx.lookup(k)?.asNumber?.()) : []; return v.length === n && v.every(Number.isFinite) ? v : null; };
  const isForm = (x) => x instanceof PDFStream && x.dict.get(N("Subtype")) === N("Form");
  const count = new Map(), listed = pages.map((page) => {
    const seen = new Set(), walk = (resources) => {
      const list = dict(resources, "XObject");
      if (list instanceof PDFDict) for (const [, ref] of list.entries()) { const x = ctx.lookup(ref); if (isForm(x) && !seen.has(x)) { seen.add(x); walk(x.dict.get(N("Resources"))); } }
    };
    walk(page.node.Resources());
    for (const x of seen) count.set(x, (count.get(x) || 0) + 1);
    return seen;
  });
  const calls = new Map(), callsOf = (x) => { if (!calls.has(x)) { const text = contentText(x); calls.set(x, text == null ? null : drawCalls(text)); } return calls.get(x); };
  return pages.map((page, i) => {
    const mine = [...listed[i]].filter((x) => count.get(x) > 1), out = new Map();
    if (!mine.length) return out;
    const v = visibleBox(page), view = [v.x, v.y, v.x + v.width, v.y + v.height], parts = new Map();
    let budget = 20000, known = true;
    const draw = (list, resources, m, seen, depth) => {
      if (!list || depth > 12) { known = false; return; }
      const objects = dict(resources, "XObject");
      for (const [name, at] of list) {
        const x = objects instanceof PDFDict ? ctx.lookup(objects.get(PDFName.of(name)) ?? objects.get(N(name))) : null;
        if (!isForm(x)) continue;
        if (!budget--) { known = false; return; }
        const box = numbers(x.dict.get(N("BBox")), 4), own = numbers(x.dict.get(N("Matrix")), 6) || [1, 0, 0, 1, 0, 0], all = times(own, times(at, m)), undo = back(all);
        if (!box || !undo) continue;
        const flat = [Math.min(box[0], box[2]), Math.min(box[1], box[3]), Math.max(box[0], box[2]), Math.max(box[1], box[3])];
        const shown = common(seen, around(flat, all));
        if (shown[0] >= shown[2] || shown[1] >= shown[3]) continue;
        if (count.get(x) > 1) { if (!parts.has(x)) parts.set(x, []); parts.get(x).push(common(flat, around(shown, undo))); }
        draw(callsOf(x), x.dict.get(N("Resources")) ?? resources, all, shown, depth + 1);
      }
    };
    const c = ctx.lookup(page.node.get(N("Contents"))), texts = (c instanceof PDFArray ? c.asArray().map((x) => ctx.lookup(x)) : [c]).filter((x) => x instanceof PDFStream).map(contentText);
    if (texts.includes(null)) known = false; else draw(drawCalls(texts.join("\n")), page.node.Resources(), [1, 0, 0, 1, 0, 0], view, 0);
    for (const x of mine) {
      const b = numbers(x.dict.get(N("BBox")), 4) || [0, 0, 0, 0], size = [Math.abs(b[2] - b[0]), Math.abs(b[3] - b[1])];
      out.set(x, { size, big: size[0] > v.width * 1.02 || size[1] > v.height * 1.02, parts: known ? parts.get(x) || [] : null });
    }
    return out;
  });
}

/**
 * `picked` (page indices) plus every page that draws from the same content as one of them: a page listed twice, or a
 * scanned spread shown as two pages, each cropped to its half. Copied as it is, such a page would carry the other's text.
 */
function withTwins(doc, picked) {
  const all = new Set(picked), pages = doc.getPages(), ctx = doc.context;
  const plain = new Map(); // streams with nothing but "q", "Q", a matrix and a clipping box are often shared and show nothing
  const shows = (s) => { if (!plain.has(s)) { const text = contentText(s); plain.set(s, text != null && /^[\s\d.+-]*(?:(?:q|Q|cm|re|W\*?|n)[\s\d.+-]*)*$/.test(text)); } return !plain.get(s); };
  const drawn = pages.map(({ node }) => { const c = ctx.lookup(node.get(N("Contents"))); return new Set([node, ...(c instanceof PDFArray ? c.asArray().map((x) => ctx.lookup(x)) : [c]).filter((x) => x instanceof PDFStream)]); });
  const used = new Set();
  const take = (i) => { for (const x of drawn[i]) used.add(x); };
  for (const i of all) take(i);
  // The same spread may also be one Form XObject drawn on both pages. A letterhead is shared too, but shows the same part
  // of itself on each of them: a page is a twin when a form shows there less than it does on a picked page.
  const forms = sharedForms(doc, pages);
  const hides = (i, j) => [...forms[i]].some(([x, here]) => {
    const there = forms[j].get(x);
    if (!there || there.parts?.length === 0) return false; // listed on that page, not drawn
    const [w, h] = here.size, inside = (a, b) => b[0] <= a[0] + w * 0.02 && b[1] <= a[1] + h * 0.02 && b[2] >= a[2] - w * 0.02 && b[3] >= a[3] - h * 0.02;
    if (!here.parts || !there.parts) return here.big || there.big; // where it is drawn is not known
    return here.parts.some((a) => !there.parts.some((b) => inside(a, b)));
  });
  for (let grew = true; grew;) {
    grew = false;
    drawn.forEach((parts, j) => {
      if (all.has(j) || (![...parts].some((x) => used.has(x) && (!(x instanceof PDFStream) || shows(x))) && !(forms[j].size && [...picked].some((i) => hides(i, j))))) return;
      all.add(j); take(j); grew = true;
    });
  }
  return all;
}

/**
 * The file to render so that the pages come out as on the screen. Pages are drawn the way they print (see renderPages),
 * and a stamp or a comment without the Print flag would be missing: here it gets the flag. `doc` is `file`, loaded.
 */
async function asSeen(file, doc, indices) {
  const HIDDEN = 2, PRINT = 4, NO_VIEW = 32;
  let changed = false;
  for (const i of indices) for (const [, a] of annotsOf(doc.getPage(i))) {
    const flags = doc.context.lookup(a.get(N("F")))?.asNumber?.() ?? 0;
    if (flags & (HIDDEN | PRINT | NO_VIEW) || [N("Link"), N("Popup")].includes(a.get(N("Subtype")))) continue;
    a.set(N("F"), doc.context.obj(flags | PRINT)); changed = true;
  }
  return changed ? new File([await doc.save({ updateFieldAppearances: false })], file.name, { type: "application/pdf" }) : file;
}

/**
 * Rebuild the pages picked by `marked(index)` as pictures of what is seen on them and copy the rest untouched, so that
 * nothing else those pages held (covered text, a cut-off margin, form fields) is in the new document.
 * `paint(g, index, scale)` draws on a picture before it is stored; `stuck` is the error for a file whose untouched
 * pages can't be separated from the rebuilt ones.
 */
async function pagesToPictures(file, marked, { dpi = 200, paint, progress, stuck }) {
  const src = await loadPdf(file), total = src.getPageCount();
  const redo = withTwins(src, new Set(Array.from({ length: total }, (_, i) => i).filter(marked)));
  const doc = await pdfjsOpen(new Uint8Array(await (await asSeen(file, src, redo)).arrayBuffer()));
  const out = await PDFDocument.create();
  const scale = dpi / 72;
  let rebuilt = 0;
  try {
    // Pages that get rebuilt as pictures are emptied in the source first: a link or a form field on an untouched
    // page would otherwise carry their original text into the output. Untouched pages are copied in one go, so
    // fonts and pictures they share are stored once.
    const kept = [], hidden = [];
    for (let i = 0; i < total; i++) { if (redo.has(i)) hidden.push(...annotsOf(src.getPage(i)).map(([, d]) => d)); else kept.push(i); }
    for (const i of redo) gutPage(src.getPage(i).node);
    const stays = annotsShown(src, kept);
    emptyAnnots(src.context, hidden.filter((d) => !stays.has(d)));
    // Pages often share one list of pictures and text blocks: what only a rebuilt page shows must not come along.
    if (kept.length && !tightenResources(src)) throw new Error(stuck);
    const copies = new Map((await out.copyPages(src, kept)).map((p, k) => [kept[k], p]));
    progress?.start(doc.numPages);
    for (let i = 0; i < doc.numPages; i++) {
      await progress?.tick(t("Page {n}", { n: i + 1 }));
      if (copies.has(i)) { out.addPage(copies.get(i)); continue; }
      const page = await doc.getPage(i + 1), base = page.getViewport({ scale: 1 }), vp = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
      const g = canvas.getContext("2d");
      g.fillStyle = "#fff"; g.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: g, viewport: vp, intent: "print" }).promise;
      paint?.(g, i, scale);
      const jpg = await out.embedJpg(await (await toBlob(canvas, "image/jpeg", 0.9)).arrayBuffer());
      out.addPage([base.width, base.height]).drawImage(jpg, { x: 0, y: 0, width: base.width, height: base.height });
      page.cleanup(); rebuilt++;
    }
  } finally { await doc.destroy(); }
  sweepPdf(out);
  return { doc: out, rebuilt };
}

const cropPdfTool = {
  id: "pdf-crop",
  title: "Crop PDF pages",
  description: "Trim margins from every page by exact millimetres, or let FileForge find the printed area and cut away the white space automatically. What is cut off is hidden, or removed for good if you tick the box.",
  keywords: ["margins", "trim", "whitespace", "cropbox", "cut"],
  accept: "application/pdf,.pdf",
  hint: "One or more PDF files",
  runLabel: "Crop pages",
  renderOptions(root, files) {
    const mode = select([["auto", "Auto: trim white margins"], ["manual", "Manual: cut this much from each edge"]], "auto");
    const pad = number(5, { min: 0, max: 50 });
    const top = number(10, { min: 0 }), right = number(10, { min: 0 }), bottom = number(10, { min: 0 }), left = number(10, { min: 0 });
    const which = select([["all", "All pages"], ["ranges", "Only these pages"]], "all");
    const ranges = el("input", { type: "text", placeholder: "1, 3-5" });
    const rangesField = field("Pages", ranges); rangesField.hidden = true;
    const autoRow = el("div", { class: "row" }, [field("Keep around the content (mm)", pad)]);
    const manualRow = el("div", { class: "row", hidden: true }, [field("Top (mm)", top), field("Right (mm)", right), field("Bottom (mm)", bottom), field("Left (mm)", left)]);
    mode.addEventListener("change", () => { autoRow.hidden = mode.value !== "auto"; manualRow.hidden = mode.value !== "manual"; });
    const picker = el("div", { hidden: true });
    which.addEventListener("change", () => { rangesField.hidden = picker.hidden = which.value !== "ranges"; });
    const forGood = checkbox("Remove the cut-off part for good (cropped pages become pictures)", false);
    const stays = el("div", { class: "stat", text: "The cut-off part stays in the file, and anyone can bring it back. Tick the box above before you share the file with someone who shouldn't see it." });
    const gone = el("div", { class: "stat", hidden: true, text: "Cropped pages are saved as pictures of what is left, so their text can't be selected or searched any more. Bookmarks and fillable fields of the document are not kept." });
    forGood.input.addEventListener("change", () => { stays.hidden = forGood.input.checked; gone.hidden = !stays.hidden; });
    root.append(el("div", { class: "row" }, [field("Mode", mode), field("Apply to", which), rangesField]), autoRow, manualRow,
      forGood.label, stays, gone, picker);
    if (files.length === 1) { closeDocs(); pagePicker(picker, files[0], ranges); }
    this.opts = { mode, pad, top, right, bottom, left, which, ranges, forGood };
  },
  async run(files, _root, progress) {
    const o = this.opts, out = [];
    for (const file of files) {
      await progress?.tick(file.name);
      const doc = await loadPdf(file);
      const total = doc.getPageCount();
      const indices = o.which.value === "all" ? Array.from({ length: total }, (_, i) => i) : parseRanges(o.ranges.value, total);
      const cropped = new Set();
      if (o.mode.value === "manual") {
        for (const i of indices) {
          const page = doc.getPage(i);
          const view = pageView(page), { width, height } = view;
          const l = Number(o.left.value) * MM, r = Number(o.right.value) * MM, tp = Number(o.top.value) * MM, b = Number(o.bottom.value) * MM;
          if (l + r >= width || tp + b >= height) throw new Error(t("The margins are larger than the page"));
          cropToView(page, view, l, b, width - r, height - tp);
          cropped.add(i);
        }
      } else {
        const boxes = new Map();
        const scale = 0.5;
        await renderPages(o.forGood.input.checked ? await asSeen(file, await loadPdf(file), indices) : file, scale, indices, async (canvas, n, wPt, hPt) => { boxes.set(n - 1, { box: inkBoxOf(canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height), wPt, hPt, cw: canvas.width, ch: canvas.height }); }, null);
        const padPt = Number(o.pad.value) * MM;
        for (const i of indices) {
          const info = boxes.get(i);
          if (!info?.box) continue;
          const page = doc.getPage(i);
          // pdf.js drew the page as it is seen (cropped, turned), so the ink box is in view coordinates, measured top-down
          const view = pageView(page), { width, height } = view;
          const kx = width / info.cw, ky = height / info.ch;
          const x0 = Math.max(0, info.box.x0 * kx - padPt), x1 = Math.min(width, info.box.x1 * kx + padPt);
          const yTop = Math.max(0, info.box.y0 * ky - padPt), yBottom = Math.min(height, info.box.y1 * ky + padPt);
          cropToView(page, view, x0, height - yBottom, x1, height - yTop);
          cropped.add(i);
        }
      }
      let done = doc, note = t("{n} of {total} pages cropped", { n: cropped.size, total });
      if (o.forGood.input.checked && indices.length) {
        const hidden = new File([await doc.save()], file.name, { type: "application/pdf" });
        // pages that look blank are rebuilt too: they may hold white text or something outside an older crop
        const asked = new Set(indices), made = await pagesToPictures(hidden, (i) => asked.has(i), { progress, stuck: "This PDF is built in a way that could leave the cut-off part inside. Choose “All pages” and try again" });
        done = made.doc;
        note += ` · ${t("the cut-off part is gone for good")}`;
        if (made.rebuilt !== cropped.size) note += ` · ${t("{pages} rebuilt as images", { pages: plural(made.rebuilt, "page") })}`;
      }
      out.push({ name: `${baseName(file.name)}-cropped.pdf`, blob: pdfBlob(await done.save()), note });
    }
    return out;
  },
};

// ---------- n-up / page size ----------

const nupTool = {
  id: "pdf-nup",
  title: "Pages per sheet",
  description: "Put 2, 4, 6 or more pages on one sheet for printing or review, or set 1 per sheet to re-flow odd-sized pages onto A4 or Letter.",
  keywords: ["n-up", "2-up", "4-up", "handout", "print", "page size", "a4", "letter", "booklet"],
  accept: "application/pdf,.pdf",
  hint: "One or more PDF files",
  runLabel: "Build sheets",
  renderOptions(root) {
    const per = select([["1", "1 per sheet (resize pages)"], ["2", "2 per sheet"], ["4", "4 per sheet"], ["6", "6 per sheet"], ["9", "9 per sheet"], ["16", "16 per sheet"]], "2");
    const sheet = select([["a4", "A4"], ["letter", "Letter"], ["a3", "A3"]], "a4");
    const orient = select([["auto", "Auto"], ["portrait", "Portrait"], ["landscape", "Landscape"]], "auto");
    const margin = number(10, { min: 0, max: 50 }), gap = number(5, { min: 0, max: 50 });
    const borders = checkbox("Thin border around each page", true);
    root.append(el("div", { class: "row" }, [field("Pages per sheet", per), field("Sheet size", sheet), field("Orientation", orient), field("Margin (mm)", margin), field("Gap (mm)", gap), borders.label]));
    this.opts = { per, sheet, orient, margin, gap, borders };
  },
  async run(files, _root, progress) {
    const o = this.opts, out = [];
    const n = Number(o.per.value);
    for (const file of files) {
      await progress?.tick(file.name);
      const src = await loadPdf(file);
      const doc = await PDFDocument.create();
      const embedded = await embedSeen(doc, src);
      const base = o.sheet.value === "letter" ? PageSizes.Letter : o.sheet.value === "a3" ? PageSizes.A3 : PageSizes.A4;
      const first = embedded[0];
      const m = Number(o.margin.value) * MM, g = Number(o.gap.value) * MM;
      const { cols, sheet: [sw, sh], cell: [cw, ch] } = nupLayout(n, [first.width, first.height], base, { orient: o.orient.value, margin: m, gap: g });
      for (let k = 0; k < embedded.length; k += n) {
        const page = doc.addPage([sw, sh]);
        for (let j = 0; j < n && k + j < embedded.length; j++) {
          const ep = embedded[k + j];
          const col = j % cols, row = Math.floor(j / cols);
          const scale = Math.min(cw / ep.width, ch / ep.height);
          const w = ep.width * scale, h = ep.height * scale;
          const x = m + col * (cw + g) + (cw - w) / 2, y = sh - m - (row + 1) * ch - row * g + (ch - h) / 2;
          page.drawPage(ep.page, { x, y, xScale: scale, yScale: scale });
          if (o.borders.input.checked && n > 1) page.drawRectangle({ x, y, width: w, height: h, borderColor: rgb(0.6, 0.6, 0.6), borderWidth: 0.5 });
        }
      }
      out.push({ name: `${baseName(file.name)}-${n}up.pdf`, blob: pdfBlob(await doc.save()), note: t("{sheets} sheets from {pages} pages", { sheets: doc.getPageCount(), pages: embedded.length }) });
    }
    return out;
  },
};

// ---------- stamp image / signature ----------

const POSITIONS = ["top-left", "top-center", "top-right", "middle-left", "middle-center", "middle-right", "bottom-left", "bottom-center", "bottom-right"];

const stampTool = {
  id: "pdf-stamp",
  title: "Stamp image or signature",
  description: "Place a PNG or JPG (a signature, logo or “PAID” stamp) on every page, the first page, the last page or a range: pick a corner, size and opacity.",
  keywords: ["signature", "sign", "logo", "stamp", "overlay", "image on pdf"],
  accept: "application/pdf,.pdf,image/png,image/jpeg,image/webp",
  hint: "Drop the PDF(s) and the image to stamp together; the image can be a transparent PNG",
  runLabel: "Stamp",
  renderOptions(root, files) {
    const pdfs = files.filter((f) => f.type === "application/pdf"), images = files.filter((f) => f.type.startsWith("image/"));
    const info = el("div", { class: "stat", text: !images.length ? t("Add the image to stamp (PNG with transparency works best)") : !pdfs.length ? t("Add at least one PDF") : t("{image} onto {n}", { image: images[0].name, n: plural(pdfs.length, "PDF") }) });
    const pos = el("div", { class: "pos-grid", role: "group", "aria-label": "Position" });
    let position = this.position || "bottom-right";
    const buttons = POSITIONS.map((p) => el("button", { type: "button", class: p === position ? "on" : "", title: p, "aria-label": p, onclick: () => { position = p; this.position = p; buttons.forEach((b, i) => b.classList.toggle("on", POSITIONS[i] === p)); } }, [el("span", { text: "•" })]));
    pos.append(...buttons);
    const size = number(20, { min: 1, max: 100 }), opacity = el("input", { type: "range", min: 5, max: 100, value: 100 }), oLabel = el("span", { class: "stat", text: "100%" });
    opacity.addEventListener("input", () => { oLabel.textContent = `${opacity.value}%`; });
    const margin = number(10, { min: 0, max: 100 });
    const which = select([["all", "All pages"], ["first", "First page"], ["last", "Last page"], ["ranges", "Only these pages"]], "all");
    const ranges = el("input", { type: "text", placeholder: "1, 3-5" });
    const rangesField = field("Pages", ranges); rangesField.hidden = true;
    which.addEventListener("change", () => { rangesField.hidden = which.value !== "ranges"; });
    root.append(info, el("div", { class: "row" }, [field("Position", pos), field("Width (% of page)", size), field("Opacity", el("div", { class: "row" }, [opacity, oLabel])), field("Margin (mm)", margin), field("Apply to", which), rangesField]));
    this.opts = { size, opacity, margin, which, ranges, get position() { return position; } };
  },
  async run(files, _root, progress) {
    const o = this.opts;
    const pdfs = files.filter((f) => f.type === "application/pdf"), image = files.find((f) => f.type.startsWith("image/"));
    if (!image) throw new Error(t("Add the image to stamp (PNG with transparency works best)"));
    if (!pdfs.length) throw new Error(t("Add at least one PDF"));
    const out = [];
    for (const file of pdfs) {
      await progress?.tick(file.name);
      const doc = await loadPdf(file);
      const bytes = image.type === "image/png" ? await image.arrayBuffer() : image.type === "image/jpeg" && jpegOrientation(new Uint8Array(await image.arrayBuffer())) === 1 ? await image.arrayBuffer() : await reencode(image, "image/png");
      const img = image.type === "image/jpeg" && jpegOrientation(new Uint8Array(await image.arrayBuffer())) === 1 ? await doc.embedJpg(bareJpeg(bytes)) : await doc.embedPng(bytes);
      const total = doc.getPageCount();
      const indices = o.which.value === "all" ? Array.from({ length: total }, (_, i) => i) : o.which.value === "first" ? [0] : o.which.value === "last" ? [total - 1] : parseRanges(o.ranges.value, total);
      const [v, h] = o.position.split("-");
      for (const i of indices) {
        const page = doc.getPage(i);
        const view = pageView(page), { width, height } = view;
        const w = (width * Number(o.size.value)) / 100, hh = (w * img.height) / img.width, m = Number(o.margin.value) * MM;
        const x = h === "left" ? m : h === "center" ? (width - w) / 2 : width - w - m;
        const y = v === "bottom" ? m : v === "middle" ? (height - hh) / 2 : height - hh - m;
        page.drawImage(img, { ...view.at(x, y), width: w, height: hh, opacity: Number(o.opacity.value) / 100, rotate: degrees(view.angle) });
      }
      out.push({ name: `${baseName(file.name)}-stamped.pdf`, blob: pdfBlob(await doc.save()), note: t("{n} of {total} pages stamped", { n: indices.length, total }) });
    }
    return out;
  },
};

// ---------- extract images ----------

function imageDataToCanvas(img) {
  const c = document.createElement("canvas");
  c.width = img.width; c.height = img.height;
  const ctx = c.getContext("2d");
  if (img.bitmap) { ctx.drawImage(img.bitmap, 0, 0); return c; }
  const out = ctx.createImageData(img.width, img.height);
  const d = out.data, s = img.data, n = img.width * img.height;
  if (img.kind === 3) d.set(s.subarray(0, n * 4));
  else if (img.kind === 2) for (let i = 0; i < n; i++) { d[i * 4] = s[i * 3]; d[i * 4 + 1] = s[i * 3 + 1]; d[i * 4 + 2] = s[i * 3 + 2]; d[i * 4 + 3] = 255; }
  else { const rowBytes = Math.ceil(img.width / 8); for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) { const bit = (s[y * rowBytes + (x >> 3)] >> (7 - (x & 7))) & 1; const i = (y * img.width + x) * 4; d[i] = d[i + 1] = d[i + 2] = bit ? 255 : 0; d[i + 3] = 255; } }
  ctx.putImageData(out, 0, 0);
  return c;
}

const extractImagesTool = {
  id: "pdf-extract-images",
  title: "Extract images from PDF",
  description: "Pull the pictures embedded in a PDF out as PNG or JPG files at their original resolution, instead of rendering whole pages.",
  keywords: ["photos", "pictures", "embedded", "export images", "figures"],
  accept: "application/pdf,.pdf",
  multiple: false,
  hint: "One PDF file",
  runLabel: "Extract images",
  renderOptions(root, files) {
    const format = select([["png", "PNG (lossless)"], ["jpeg", "JPEG"]], "png");
    const minSize = number(64, { min: 1 }), dedupe = checkbox("Skip repeated images (logos, backgrounds)", true);
    const info = el("div", { class: "stat", text: "Counting pages…" });
    root.append(el("div", { class: "row" }, [field("Format", format), field("Skip images smaller than (px)", minSize), dedupe.label]), info);
    pageCount(files[0]).then((n) => { info.textContent = `${files[0].name}: ${plural(n, "page")}`; }).catch((err) => { info.textContent = err.message; });
    this.opts = { format, minSize, dedupe };
  },
  async run(files, _root, progress) {
    const o = this.opts, file = files[0];
    const data = new Uint8Array(await file.arrayBuffer());
    const doc = await pdfjsOpen(data);
    const out = [], seen = new Set();
    const mime = o.format.value === "png" ? "image/png" : "image/jpeg", ext = o.format.value === "png" ? "png" : "jpg";
    const min = Number(o.minSize.value) || 1;
    try {
      progress?.start(doc.numPages);
      for (let n = 1; n <= doc.numPages; n++) {
        await progress?.tick(t("Page {n}", { n }));
        const page = await doc.getPage(n);
        const ops = await page.getOperatorList();
        let k = 0;
        for (let i = 0; i < ops.fnArray.length; i++) {
          if (ops.fnArray[i] !== pdfjsLib.OPS.paintImageXObject && ops.fnArray[i] !== pdfjsLib.OPS.paintImageXObjectRepeat) continue;
          const name = ops.argsArray[i][0];
          if (o.dedupe.input.checked && seen.has(name)) continue;
          seen.add(name);
          let img;
          try { img = await new Promise((res, rej) => { const timer = setTimeout(() => rej(new Error("timeout")), 10000); (name.startsWith("g_") ? page.commonObjs : page.objs).get(name, (v) => { clearTimeout(timer); res(v); }); }); } catch (_) { continue; }
          if (!img || Math.max(img.width, img.height) < min) continue;
          const c = imageDataToCanvas(img);
          k++;
          out.push({ name: `${baseName(file.name)}-p${n}-${k}.${ext}`, blob: await toBlob(c, mime, 0.92), note: `${c.width} × ${c.height}` });
        }
        page.cleanup();
      }
    } finally { await doc.destroy(); }
    if (!out.length) throw new Error(t("No embedded images found (scans drawn as a single page image count, but vector graphics do not)"));
    return out;
  },
};

// ---------- booklet imposition ----------

/** Sheet sides for saddle-stitch printing: [[left, right], …] of 0-based page indices (null = blank), n a multiple of 4. */
export function bookletOrder(n, rtl = false) {
  const sides = [];
  for (let i = 0; i < n / 2; i++) {
    const pair = i % 2 === 0 ? [n - 1 - i, i] : [i, n - 1 - i]; // front: last|first, back: second|second-to-last
    sides.push(rtl ? pair.reverse() : pair);
  }
  return sides;
}

const bookletTool = {
  id: "pdf-booklet",
  title: "Booklet",
  description: "Re-order and pair pages so that a double-sided print folds into a booklet: 2 pages per side, blank pages added to a multiple of 4. Print on both sides, flip on the short edge, fold, staple.",
  keywords: ["imposition", "saddle stitch", "fold", "zine", "print", "brochure", "2-up", "duplex"],
  accept: "application/pdf,.pdf",
  multiple: false,
  hint: "One PDF",
  runLabel: "Make booklet",
  renderOptions(root, files) {
    const sheet = select([["a4", "A4"], ["letter", "Letter"], ["a3", "A3"], ["same", "Same as the pages (2 × width)"]], "a4");
    const binding = select([["left", "Left (Latin, Cyrillic)"], ["right", "Right (Arabic, Hebrew, manga)"]], "left");
    const margin = number(8, { min: 0, max: 50 }), gutter = number(6, { min: 0, max: 50 });
    const line = checkbox("Dotted fold line", true);
    const stat = el("div", { class: "stat" });
    root.append(el("div", { class: "row" }, [field("Sheet size", sheet), field("Binding edge", binding), field("Margin (mm)", margin), field("Gutter at the fold (mm)", gutter), line.label]), stat);
    this.opts = { sheet, binding, margin, gutter, line };
    pageCount(files[0]).then((n) => { const total = Math.ceil(n / 4) * 4; stat.textContent = t("{pages} pages → {sheets} sheets ({blank} blank pages added)", { pages: n, sheets: total / 4, blank: total - n }); }).catch(() => {});
  },
  async run(files, _root, progress) {
    const o = this.opts, file = files[0];
    await progress?.tick(file.name);
    const src = await loadPdf(file);
    const n = src.getPageCount(), total = Math.ceil(n / 4) * 4;
    const doc = await PDFDocument.create();
    const embedded = await embedSeen(doc, src);
    const first = embedded[0];
    let sw, sh;
    if (o.sheet.value === "same") { sw = first.width * 2; sh = first.height; }
    else { const base = o.sheet.value === "letter" ? PageSizes.Letter : o.sheet.value === "a3" ? PageSizes.A3 : PageSizes.A4; [sw, sh] = [base[1], base[0]]; }
    const m = Number(o.margin.value) * MM, g = Number(o.gutter.value) * MM;
    const cw = sw / 2 - m - g, ch = sh - 2 * m;
    for (const side of bookletOrder(total, o.binding.value === "right")) {
      const page = doc.addPage([sw, sh]);
      side.forEach((idx, k) => {
        if (idx >= n) return;
        const ep = embedded[idx];
        const scale = Math.min(cw / ep.width, ch / ep.height);
        const w = ep.width * scale, h = ep.height * scale;
        const x = k === 0 ? sw / 2 - g - w : sw / 2 + g;
        page.drawPage(ep.page, { x, y: (sh - h) / 2, xScale: scale, yScale: scale });
      });
      if (o.line.input.checked) page.drawLine({ start: { x: sw / 2, y: m / 2 }, end: { x: sw / 2, y: sh - m / 2 }, thickness: 0.4, color: rgb(0.6, 0.6, 0.6), dashArray: [3, 3] });
    }
    return [{ name: `${baseName(file.name)}-booklet.pdf`, blob: pdfBlob(await doc.save()), note: t("{sheets} sheets · print double-sided, flip on the short edge", { sheets: total / 4 }) }];
  },
};

// ---------- fill and flatten forms ----------

function fieldKind(f) {
  const L = PDFLib;
  if (f instanceof L.PDFTextField) return "text";
  if (f instanceof L.PDFCheckBox) return "check";
  if (f instanceof L.PDFRadioGroup) return "radio";
  if (f instanceof L.PDFDropdown) return "dropdown";
  if (f instanceof L.PDFOptionList) return "list";
  return "other";
}

const formTool = {
  id: "pdf-form",
  title: "Fill PDF form",
  description: "Type into the fields of a fillable PDF (text, checkboxes, choices) and save it, optionally flattened so the answers become part of the page and can no longer be edited.",
  keywords: ["form", "fields", "fill", "flatten", "acroform", "checkbox", "application", "sign"],
  accept: "application/pdf,.pdf",
  multiple: false,
  hint: "One PDF with form fields",
  runLabel: "Save PDF",
  renderOptions(root, files) {
    root.dataset.noremember = "";
    const flatten = checkbox("Flatten: make the fields read-only", false);
    const stat = el("div", { class: "stat", text: "Reading the form…" });
    const list = el("div", { class: "form-fields" });
    root.append(el("div", { class: "row" }, [flatten.label]), stat, list);
    this.inputs = []; this.flatten = flatten;
    loadPdf(files[0]).then((doc) => {
      const fields = doc.getForm().getFields();
      if (!fields.length) { stat.textContent = t("This PDF has no form fields. You can still flatten it, or use Stamp to place text and signatures."); return; }
      stat.textContent = plural(fields.length, "field");
      for (const f of fields) {
        const kind = fieldKind(f), name = f.getName();
        let input;
        try {
          if (kind === "text") { const multi = f.isMultiline?.(); input = el(multi ? "textarea" : "input", { type: "text", "data-noremember": "" }); input.value = f.getText?.() || ""; if (f.isReadOnly?.()) input.disabled = true; }
          else if (kind === "check") { input = el("input", { type: "checkbox", "data-noremember": "" }); input.checked = f.isChecked(); }
          else if (kind === "radio" || kind === "dropdown" || kind === "list") {
            const opts = f.getOptions();
            const cur = kind === "radio" ? f.getSelected() : f.getSelected()?.[0];
            input = select([["", "—"], ...opts.map((o) => [o, o])], cur ?? "", { "data-noremember": "" });
          } else continue;
        } catch (_) { continue; }
        this.inputs.push({ field: f, kind, input });
        list.append(kind === "check" ? el("label", { class: "check" }, [input, el("span", { text: name })]) : el("label", { class: "field" }, [el("span", { class: "field-label", text: name }), input]));
      }
    }).catch((err) => { stat.textContent = err.message; });
  },
  async run(files, _root, progress) {
    const file = files[0];
    await progress?.tick(file.name);
    const doc = await loadPdf(file);
    const form = doc.getForm();
    let filled = 0, texts = "";
    for (const { field: f0, kind, input } of this.inputs) {
      let f;
      try { f = form.getField(f0.getName()); } catch (_) { continue; }
      try {
        if (kind === "text") { if (input.disabled) continue; f.setText(input.value || ""); texts += input.value; filled++; }
        else if (kind === "check") { if (input.checked) f.check(); else f.uncheck(); filled++; }
        else if (input.value) { f.select(input.value); texts += input.value; filled++; }
        if (kind !== "text" && kind !== "check") { try { texts += f.getOptions().join(""); } catch (_) { /* a radio group has no option list */ } }
      } catch (err) { throw new Error(t("Field \"{name}\": {msg}", { name: f0.getName(), msg: err.message })); }
    }
    if (!this.inputs.length && !this.flatten.input.checked) throw new Error("This PDF has no form fields");
    const font = await fontFor(doc, texts, false);
    try { form.updateFieldAppearances(font); } catch (_) { /* some fields have no widgets to draw */ }
    if (this.flatten.input.checked) form.flatten();
    return [{ name: `${baseName(file.name)}-${this.flatten.input.checked ? "flat" : "filled"}.pdf`, blob: pdfBlob(await doc.save()), note: this.flatten.input.checked ? t("{n} fields filled, flattened", { n: filled }) : t("{n} fields filled", { n: filled }) }];
  },
};

// ---------- sign & fill any PDF ----------
// Places text, dates, ticks, crosses and a signature anywhere on any PDF, not only on form fields. Items are kept
// in pdf.js viewport units (scale 1, page rotation applied), so convertToPdfPoint maps them back for pdf-lib.

const SIGN_KEY = "fileforge.signature";
const INKS = { black: "#111111", blue: "#1a3fa8", red: "#c62828" };

/** A transparent PNG data URL of `canvas` trimmed to the drawn pixels (with a small margin), or null if empty. */
function trimToInk(canvas) {
  const g = canvas.getContext("2d", { willReadFrequently: true });
  const { width: w, height: h } = canvas;
  const d = g.getImageData(0, 0, w, h).data;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (d[(y * w + x) * 4 + 3] > 16) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (x1 < 0) return null;
  const m = 6; x0 = Math.max(0, x0 - m); y0 = Math.max(0, y0 - m); x1 = Math.min(w - 1, x1 + m); y1 = Math.min(h - 1, y1 + m);
  const out = document.createElement("canvas");
  out.width = x1 - x0 + 1; out.height = y1 - y0 + 1;
  out.getContext("2d").drawImage(canvas, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
  return out.toDataURL("image/png");
}

/** ✓ or ✗ as a PNG data URL in the given colour. */
function markImage(kind, colour) {
  const c = document.createElement("canvas");
  c.width = c.height = 96;
  const g = c.getContext("2d");
  g.strokeStyle = colour; g.lineWidth = 12; g.lineCap = "round"; g.lineJoin = "round";
  g.beginPath();
  if (kind === "check") { g.moveTo(14, 52); g.lineTo(38, 78); g.lineTo(84, 18); }
  else { g.moveTo(18, 18); g.lineTo(78, 78); g.moveTo(78, 18); g.lineTo(18, 78); }
  g.stroke();
  return c.toDataURL("image/png");
}

const loadImg = (src) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error("Could not read that image")); i.src = src; });

const signTool = {
  id: "pdf-sign",
  title: "Sign & fill PDF",
  description: "Sign any PDF and fill it in where there are no form fields: draw, type or upload your signature, add text, today's date, ticks and crosses anywhere on the page, then save.",
  keywords: ["sign", "signature", "e-sign", "fill", "fill in", "text on pdf", "add text", "date", "tick", "check", "contract", "підпис"],
  accept: "application/pdf,.pdf",
  multiple: false,
  hint: "One PDF: a contract, application or any form, even a scanned one",
  runLabel: "Save signed PDF",
  renderOptions(root, files) {
    const file = files[0];
    const st = this.state?.file === file ? this.state : { file, items: [], seq: 0 };
    this.state = st;
    let tool = null, selected = null;
    let signature = st.signature || null;
    if (!signature) try { signature = localStorage.getItem(SIGN_KEY) || null; } catch (_) { /* private mode */ }

    // ---- toolbar ----
    const TOOLS = [["text", "Text", "T"], ["date", "Date", "📅"], ["check", "Tick", "✓"], ["cross", "Cross", "✗"], ["sign", "Signature", "✍"]];
    const toolBtns = TOOLS.map(([id, label, glyph]) => el("button", { type: "button", class: "chip-btn", "aria-pressed": "false", onclick: () => setTool(tool === id ? null : id) }, [el("span", { class: "glyph", text: glyph }), label]));
    const ink = select([["black", "Black ink"], ["blue", "Blue ink"], ["red", "Red ink"]], "black");
    const fontSize = select([["9", "9 pt"], ["10", "10 pt"], ["11", "11 pt"], ["12", "12 pt"], ["14", "14 pt"], ["18", "18 pt"], ["24", "24 pt"]], "11");
    const hint = el("div", { class: "stat" });
    const setTool = (id) => {
      tool = id;
      toolBtns.forEach((b, i) => { const on = TOOLS[i][0] === id; b.classList.toggle("on", on); b.setAttribute("aria-pressed", on ? "true" : "false"); });
      pagesBox.classList.toggle("placing", !!id);
      hint.textContent = !id ? t("Pick what to add, then click on the page. Drag items to move them, the corner to resize, double-click text to edit.")
        : id === "sign" && !signature ? t("Create your signature first: draw, type or upload it below.")
        : t("Click on the page where it should go.");
      if (id === "sign" && !signature) openPad("draw");
    };

    // ---- signature panel ----
    const sigPreview = el("div", { class: "sig-preview" });
    const remember = checkbox("Remember my signature in this browser", (() => { try { return !!localStorage.getItem(SIGN_KEY); } catch (_) { return false; } })());
    const padBox = el("div", { class: "sig-pad", hidden: true });
    const upload = el("input", { type: "file", accept: "image/*", hidden: true });
    const paintSig = () => {
      sigPreview.replaceChildren(signature ? el("img", { src: signature, alt: "Your signature" }) : el("span", { class: "stat", text: "No signature yet" }));
    };
    const setSignature = (url) => {
      signature = url; st.signature = url; paintSig();
      try { if (remember.input.checked && url) localStorage.setItem(SIGN_KEY, url); } catch (_) { /* quota or private mode */ }
      padBox.hidden = true;
      if (url) setTool("sign");
    };
    remember.input.addEventListener("change", () => { try { if (remember.input.checked && signature) localStorage.setItem(SIGN_KEY, signature); else if (!remember.input.checked) localStorage.removeItem(SIGN_KEY); } catch (_) { /* ignore */ } });
    upload.addEventListener("change", async () => {
      const f = upload.files[0]; upload.value = "";
      if (!f) return;
      try {
        const img = await loadImg(URL.createObjectURL(f));
        const k = Math.min(1, 900 / img.naturalWidth);
        const c = document.createElement("canvas");
        c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
        const g = c.getContext("2d", { willReadFrequently: true });
        g.drawImage(img, 0, 0, c.width, c.height);
        // a photo or scan of a signature on paper: make the paper transparent
        const id = g.getImageData(0, 0, c.width, c.height);
        liftInk(id);
        g.putImageData(id, 0, 0);
        const url = trimToInk(c);
        if (!url) throw new Error("No signature found in that image");
        setSignature(url);
      } catch (err) { toast(err.message, "error"); }
    });
    const openPad = (kind) => {
      padBox.hidden = false;
      const colour = INKS[ink.value] || INKS.black;
      if (kind === "draw") {
        const c = el("canvas", { class: "sig-canvas", width: 900, height: 300 });
        const g = c.getContext("2d");
        g.strokeStyle = colour; g.lineWidth = 5; g.lineCap = "round"; g.lineJoin = "round";
        let last = null;
        const at = (e) => { const r = c.getBoundingClientRect(); return { x: (e.clientX - r.left) * c.width / r.width, y: (e.clientY - r.top) * c.height / r.height }; };
        c.addEventListener("pointerdown", (e) => { c.setPointerCapture(e.pointerId); last = at(e); g.beginPath(); g.arc(last.x, last.y, 2.4, 0, Math.PI * 2); g.fillStyle = colour; g.fill(); });
        c.addEventListener("pointermove", (e) => {
          if (!last) return;
          const p = at(e);
          g.beginPath(); g.moveTo(last.x, last.y);
          g.quadraticCurveTo(last.x, last.y, (last.x + p.x) / 2, (last.y + p.y) / 2); g.lineTo(p.x, p.y); g.stroke();
          last = p;
        });
        const stop = () => { last = null; };
        c.addEventListener("pointerup", stop); c.addEventListener("pointercancel", stop);
        padBox.replaceChildren(
          el("div", { class: "stat", text: "Sign with the mouse, a trackpad or a finger" }), c,
          el("div", { class: "actions" }, [
            el("button", { type: "button", class: "primary", text: "Use this signature", onclick: () => { const url = trimToInk(c); if (url) setSignature(url); else toast("Draw your signature first", "error"); } }),
            el("button", { type: "button", text: "Clear", onclick: () => g.clearRect(0, 0, c.width, c.height) }),
            el("button", { type: "button", text: "Cancel", onclick: () => { padBox.hidden = true; } }),
          ]),
        );
      } else {
        const name = el("input", { type: "text", placeholder: "Your name", "data-noremember": "" });
        const c = el("canvas", { class: "sig-canvas", width: 900, height: 220 });
        const paint = () => {
          const g = c.getContext("2d");
          g.clearRect(0, 0, c.width, c.height);
          g.fillStyle = colour; g.textBaseline = "middle";
          let size = 110;
          g.font = `italic ${size}px "Segoe Script", "Brush Script MT", "Snell Roundhand", "Apple Chancery", "URW Chancery L", cursive`;
          while (size > 30 && g.measureText(name.value).width > c.width - 40) { size -= 6; g.font = g.font.replace(/\d+px/, `${size}px`); }
          g.fillText(name.value, 20, c.height / 2);
        };
        name.addEventListener("input", paint);
        padBox.replaceChildren(
          field("Type your name", name), c,
          el("div", { class: "actions" }, [
            el("button", { type: "button", class: "primary", text: "Use this signature", onclick: () => { const url = trimToInk(c); if (url) setSignature(url); else toast("Type your name first", "error"); } }),
            el("button", { type: "button", text: "Cancel", onclick: () => { padBox.hidden = true; } }),
          ]),
        );
        setTimeout(() => name.focus(), 0);
      }
    };

    const pagesBox = el("div", { class: "sign-pages" });
    const info = el("div", { class: "stat" });
    root.append(
      el("div", { class: "annot-bar" }, [el("div", { class: "chip-row" }, toolBtns), el("div", { class: "row" }, [field("Ink", ink), field("Text size", fontSize)])]),
      hint,
      el("div", { class: "sig-row" }, [
        el("span", { class: "field-label", text: "Your signature" }), sigPreview,
        el("button", { type: "button", text: "Draw", onclick: () => openPad("draw") }),
        el("button", { type: "button", text: "Type it", onclick: () => openPad("type") }),
        el("button", { type: "button", text: "Upload image", onclick: () => upload.click() }), upload,
        remember.label,
      ]),
      padBox,
      pagesBox, info,
    );
    paintSig(); setTool(null);

    // ---- pages ----
    const layers = [];
    const select_ = (it) => { selected = it; for (const l of layers) for (const n of l.layer.children) n.classList.toggle("selected", n._item === it); };
    const paintInfo = () => { info.textContent = st.items.length ? plural(st.items.length, "item") : t("Nothing added yet"); };
    const place = (it) => {
      const L = layers[it.page]; if (!L) return;
      let node = [...L.layer.children].find((n) => n._item === it);
      if (!node) {
        node = el("div", { class: `sign-item ${it.kind === "text" ? "is-text" : "is-img"}` });
        node._item = it;
        const del = el("button", { type: "button", class: "sign-del", title: "Remove", "aria-label": "Remove", text: "×", onpointerdown: (e) => e.stopPropagation(), onclick: (e) => { e.stopPropagation(); remove(it); } });
        const handle = el("span", { class: "sign-handle", title: "Drag to resize" });
        if (it.kind === "text") {
          const body = el("div", { class: "sign-text", spellcheck: "false" });
          body.textContent = it.text;
          body.addEventListener("dblclick", () => edit(node));
          body.addEventListener("input", () => { it.text = body.innerText.replace(/\n$/, ""); });
          body.addEventListener("blur", () => { body.contentEditable = "false"; node.classList.remove("editing"); if (!it.text.trim()) remove(it); });
          body.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") body.blur(); });
          node.append(body);
        } else node.append(el("img", { src: it.src, alt: "", draggable: false }));
        node.append(del, handle);
        drag(node, it, handle);
        L.layer.append(node);
      }
      const s = L.scale;
      node.style.left = `${it.x * s}px`; node.style.top = `${it.y * s}px`;
      if (it.kind === "text") { const b = node.querySelector(".sign-text"); b.style.fontSize = `${it.size * s}px`; b.style.color = it.color; }
      else { node.style.width = `${it.w * s}px`; node.style.height = `${it.h * s}px`; }
      paintInfo();
    };
    const edit = (node) => {
      const body = node.querySelector(".sign-text"); if (!body) return;
      node.classList.add("editing"); body.contentEditable = "true"; body.focus();
      const r = document.createRange(); r.selectNodeContents(body); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
    };
    const remove = (it) => {
      st.items = st.items.filter((x) => x !== it);
      for (const l of layers) for (const n of [...l.layer.children]) if (n._item === it) n.remove();
      if (selected === it) selected = null;
      paintInfo();
    };
    const drag = (node, it, handle) => {
      let start = null, orig = null, resizing = false;
      node.addEventListener("pointerdown", (e) => {
        if (node.classList.contains("editing")) return;
        e.stopPropagation(); e.preventDefault();
        select_(it);
        resizing = e.target === handle;
        start = { x: e.clientX, y: e.clientY }; orig = { ...it };
        node.setPointerCapture(e.pointerId);
      });
      node.addEventListener("pointermove", (e) => {
        if (!start) return;
        const s = layers[it.page].scale, dx = (e.clientX - start.x) / s, dy = (e.clientY - start.y) / s;
        if (resizing) {
          if (it.kind === "text") it.size = Math.max(5, Math.min(96, orig.size + dy * 0.6));
          else { const w = Math.max(8, orig.w + dx); it.h = orig.h * (w / orig.w); it.w = w; }
        } else { it.x = orig.x + dx; it.y = orig.y + dy; }
        place(it);
      });
      const end = () => { start = null; };
      node.addEventListener("pointerup", end); node.addEventListener("pointercancel", end);
    };
    const add = async (pageIndex, x, y) => {
      const kind = tool; // the toolbar may change while the image loads
      const colour = INKS[ink.value] || INKS.black;
      const base = { id: ++st.seq, page: pageIndex, color: colour };
      let it;
      if (kind === "text" || kind === "date") {
        const size = Number(fontSize.value) || 11;
        it = { ...base, kind: "text", x, y: y - size * 0.6, size, text: kind === "date" ? new Date().toLocaleDateString(getLang() === "uk" ? "uk-UA" : undefined) : "" };
      } else {
        const src = kind === "sign" ? signature : markImage(kind, colour);
        if (!src) { openPad("draw"); return; }
        const img = await loadImg(src);
        const w = kind === "sign" ? 150 : 14, h = w * img.naturalHeight / img.naturalWidth;
        it = { ...base, kind: "img", src, x: x - w / 2, y: y - h / 2, w, h };
      }
      st.items.push(it);
      place(it); select_(it);
      if (it.kind === "text") { const node = [...layers[pageIndex].layer.children].find((n) => n._item === it); if (it.text) { /* date: ready */ } else edit(node); }
      if (kind !== "check" && kind !== "cross") setTool(null);
    };

    const onKey = (e) => {
      if (!root.isConnected) { document.removeEventListener("keydown", onKey); return; }
      if (!selected || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable) return;
      if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); remove(selected); }
    };
    document.addEventListener("keydown", onKey);

    closeDocs();
    openDoc(file).then(async (doc) => {
      this.doc = doc;
      this.viewports = [];
      const width = Math.min(820, root.clientWidth > 200 ? root.clientWidth - 40 : 820);
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const io = new IntersectionObserver((entries) => {
        for (const e of entries) if (e.isIntersecting) { io.unobserve(e.target); paintPage(e.target._index); }
      }, { root: pagesBox, rootMargin: "400px" });
      const paintPage = (i) => renderThumb(doc, i, Math.round(width * dpr)).then((c) => { c.className = "sign-canvas"; layers[i].sheet.querySelector(".ph")?.replaceWith(c); }).catch(() => {});
      for (let i = 0; i < doc.numPages; i++) {
        const vp = (await doc.getPage(i + 1)).getViewport({ scale: 1 });
        this.viewports.push(vp);
        const scale = width / vp.width;
        const layer = el("div", { class: "sign-layer" });
        const sheet = el("div", { class: "sign-sheet", style: `width:${width}px;height:${Math.round(vp.height * scale)}px` }, [el("div", { class: "ph" }), layer, el("span", { class: "page-n", text: `${i + 1} / ${doc.numPages}` })]);
        sheet._index = i;
        layers.push({ sheet, layer, scale });
        sheet.addEventListener("pointerdown", (e) => {
          if (e.target.closest(".sign-item")) return;
          const r = sheet.getBoundingClientRect();
          const x = (e.clientX - r.left) / scale, y = (e.clientY - r.top) / scale;
          if (tool) { e.preventDefault(); add(i, x, y).catch((err) => toast(err.message, "error")); }
          else select_(null);
        });
        pagesBox.append(sheet);
        if (i < 2) paintPage(i); else io.observe(sheet);
      }
      for (const it of st.items) place(it);
      paintInfo();
    }).catch((err) => { pagesBox.replaceChildren(el("p", { class: "stat bad", text: err.message })); });
  },
  async run(files) {
    const st = this.state;
    if (!st?.items.length) throw new Error("Add a signature, text or a mark first");
    const doc = await loadPdf(files[0]);
    const pages = doc.getPages();
    const images = new Map();
    for (const it of st.items) {
      const vp = this.viewports[it.page], page = pages[it.page];
      if (!vp || !page) continue;
      const rotate = degrees(vp.rotation || 0);
      if (it.kind === "text") {
        const text = it.text.trim();
        if (!text) continue;
        const font = await fontFor(doc, text, false);
        // the text box's top-left is (x, y); its first baseline sits about one em lower
        const [px, py] = vp.convertToPdfPoint(it.x + 2, it.y + it.size * 1.02);
        const c = it.color, rgbOf = (h) => rgb(parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255);
        page.drawText(text, { x: px, y: py, size: it.size, font, color: rgbOf(c), lineHeight: it.size * 1.2, rotate });
      } else {
        if (!images.has(it.src)) images.set(it.src, await doc.embedPng(Uint8Array.from(atob(it.src.split(",")[1]), (ch) => ch.charCodeAt(0))));
        const [px, py] = vp.convertToPdfPoint(it.x, it.y + it.h);
        page.drawImage(images.get(it.src), { x: px, y: py, width: it.w, height: it.h, rotate });
      }
    }
    const blob = pdfBlob(await doc.save());
    return [{ name: `${baseName(files[0].name)}-signed.pdf`, blob, note: plural(st.items.length, "item") }];
  },
};

export const pdfTools = [mergeTool, splitTool, signTool, reorderTool, rotatePdfTool, deletePagesTool, cropPdfTool, nupTool, bookletTool, pageNumbersTool, watermarkPdfTool, stampTool, formTool, compressPdfTool, pdfMetadataTool, imagesToPdfTool, pdfToImagesTool, extractImagesTool, pdfToTextTool];

// Shared with the PDF tools in pdf-more.js (passwords, repair, redact, compare).
export { shrinkFonts, pdfjsLib, pdfjsOpen, openDoc, closeDocs, renderThumb, renderPages, loadPdf, pdfBlob, fontFor, unusedContent, gutPage, annotsOf, emptyAnnots, tightenResources, annotsShown, sweepPdf, stripMetadata, pagesToPictures, withTwins, jpegInside, infoRows, pageView, embedPicture, fitPdf, rasterisePdf, toBlob as canvasBlob };
