// Notes in MP4, MOV and HEIC files. The files are put together here, box by box.
import test from "node:test";
import assert from "node:assert/strict";
import { boxKind, iso6709, patched, readHeic, readVideo } from "../app/box-notes.js";

const bytes = (...parts) => new Uint8Array(parts.flatMap((p) => (typeof p === "string" ? [...p].map((c) => c.charCodeAt(0)) : typeof p === "number" ? [p] : [...p])));
const n16 = (v) => [(v >> 8) & 255, v & 255], n32 = (v) => [(v >>> 24) & 255, (v >> 16) & 255, (v >> 8) & 255, v & 255];
const box = (type, ...parts) => { const body = bytes(...parts); return bytes(n32(body.length + 8), type, body); };
const all = async (blob) => new Uint8Array(await blob.arrayBuffer());
const latin = (b) => String.fromCharCode(...b);
const cleaned = (blob, r) => new Blob(patched(blob, r.patches));
const PLACE = "+48.8582+002.2945+035.000/";

test("kinds are told by the first box", () => {
  assert.equal(boxKind(box("ftyp", "isom", n32(0))), "video");
  assert.equal(boxKind(box("ftyp", "heic", n32(0))), "heic");
  assert.equal(boxKind(box("ftyp", "M4A ", n32(0))), null);
  assert.equal(boxKind(bytes("plain text, nothing more")), null);
});

test("places come as degrees, or with minutes and seconds", () => {
  assert.equal(iso6709(PLACE), "48.85820, 2.29450");
  assert.equal(iso6709("-3351.48+15112.60/"), "-33.85800, 151.21000");
  assert.equal(iso6709("+485129.6+0021740.2/"), "48.85822, 2.29450");
  assert.equal(iso6709("somewhere"), "");
});

test("a video: notes of both kinds are read and overwritten, everything else stays", async () => {
  const mvhd = box("mvhd", n32(0), n32(3880000000), n32(3880000000), n32(1000), n32(4000));
  const keys = ["com.apple.quicktime.make", "com.apple.quicktime.location.ISO6709"].map((k) => box("mdta", k));
  const item = (i, v) => { const data = box("data", n32(1), n32(0), v); return bytes(n32(data.length + 8), n32(i), data); };
  const meta = box("meta", box("hdlr", n32(0), n32(0), "mdta", n32(0), n32(0), n32(0), 0), box("keys", n32(0), n32(2), ...keys), box("ilst", item(1, "TestCam"), item(2, PLACE)));
  const udta = box("udta", box("\u00a9xyz", n16(PLACE.length), n16(0x15c7), PLACE), box("chpl", n32(0), "Chapter one"));
  const stsd = box("stsd", n32(0), n32(1), box("gpmd", n32(0), n32(0)));
  const trak = box("trak", box("mdia", box("minf", box("stbl", stsd))));
  const file = new Blob([box("ftyp", "qt  ", n32(0)), box("mdat", "picture and sound"), box("moov", mvhd, trak, udta, meta)]);
  const r = await readVideo(file);
  assert.deepEqual(r.notes.place, ["48.85820, 2.29450"]);
  assert.deepEqual(r.notes.make, ["TestCam"]);
  assert.match(r.notes.date[0], /^2026-12-/);
  assert.deepEqual(r.sensor, ["gpmd"]);
  const copy = cleaned(file, r), text = latin(await all(copy)), again = await readVideo(copy);
  assert.equal(copy.size, file.size);
  assert.deepEqual([again.notes, again.others, again.patches], [{}, [], []]);
  for (const gone of ["48.8582", "TestCam", "location"]) assert.ok(!text.includes(gone), gone);
  for (const kept of ["picture and sound", "Chapter one", "gpmd"]) assert.ok(text.includes(kept), kept);
});

test("a cut-off video is refused in words", async () => {
  await assert.rejects(readVideo(new Blob([box("ftyp", "isom", n32(0)), bytes(n32(5000), "mdat", "half")])), /no index/);
});

test("a HEIC photo: EXIF and XMP are found through the index and overwritten", async () => {
  const ftyp = box("ftyp", "heic", n32(0));
  const tiff = bytes("MM", n16(42), n32(8), n16(1), n16(0x0110), n16(2), n32(8), n32(26), n32(0), "TestCam\0");
  const exif = bytes(n32(6), "Exif", 0, 0, tiff), xmp = bytes("<x:xmpmeta>Anna</x:xmpmeta>"), picture = bytes("picture data");
  const infe = (id, type, ...rest) => box("infe", 2, 0, 0, 0, n16(id), n16(0), type, 0, ...rest);
  const meta = (at) => box("meta", n32(0), box("hdlr", n32(0), n32(0), "pict", n32(0), n32(0), n32(0), 0),
    box("iinf", n32(0), n16(3), infe(1, "hvc1"), infe(2, "Exif"), infe(3, "mime", "application/rdf+xml", 0)),
    box("iloc", n32(0), 0x44, 0, n16(3), ...[[1, picture], [2, exif], [3, xmp]].map(([id, data], i, list) => bytes(n16(id), n16(0), n16(1), n32(at + list.slice(0, i).reduce((s, x) => s + x[1].length, 0)), n32(data.length)))));
  const start = ftyp.length + meta(0).length + 8, file = new Blob([ftyp, meta(start), box("mdat", picture, exif, xmp)]);
  const r = await readHeic(file);
  assert.equal(latin(r.exif.subarray(0, 2)), "MM");
  assert.ok(latin(r.exif).includes("TestCam"));
  assert.ok(r.xmp.includes("Anna"));
  const copy = cleaned(file, r), text = latin(await all(copy)), again = await readHeic(copy);
  assert.equal(copy.size, file.size);
  assert.deepEqual([again.exif, again.xmp, again.patches], [null, "", []]);
  assert.ok(text.includes("picture data") && !text.includes("TestCam") && !text.includes("Anna"));
});
