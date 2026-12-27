// Rebuilds a PDF whose end is missing (a download that was cut off). The last bytes hold the table of objects and the
// link to the document root, so without them readers give up even when every page is there. This scans the bytes for
// complete objects, unpacks object streams, and writes a new file with its own page tree over the pages that survived.
// No DOM and no libraries, so the tests can run it in Node.

const latin1 = (bytes) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
  return s;
};
const toBytes = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));

async function inflate(bytes) {
  const out = [];
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out.push(value);
  }
  return new Uint8Array(await new Blob(out).arrayBuffer());
}

/** The dictionary of an object: everything before its stream, if it has one. */
const dictOf = (body) => {
  const i = body.search(/>>\s*stream\r?\n/);
  return i < 0 ? body : body.slice(0, i + 2);
};
const isPage = (body) => /\/Type\s*\/Page(?![A-Za-z])/.test(dictOf(body));

/** The value of a key: an array, a reference, a number or a whole nested dictionary; "" when it is not there. */
function valueOf(body, key) {
  const m = new RegExp(`/${key}\\s*(?=<<)|/${key}\\s*(\\[[^\\]]*\\]|\\d+\\s+\\d+\\s+R|-?\\d+)`).exec(body);
  if (!m) return "";
  if (m[1]) return m[1];
  const from = m.index + m[0].length;
  let depth = 0;
  for (const b of body.slice(from).matchAll(/<<|>>/g)) {
    depth += b[0] === "<<" ? 1 : -1;
    if (!depth) return body.slice(from, from + b.index + 2);
  }
  return "";
}

/** Every complete "N G obj … endobj" in the file; a later copy of a number replaces an earlier one, as in a PDF. */
function scanObjects(text) {
  const objects = new Map();
  const start = /(?:^|[^0-9])(\d{1,10})\s+(\d{1,5})\s+obj\b/g;
  let m;
  while ((m = start.exec(text))) {
    const from = m.index + m[0].length;
    let end = text.indexOf("endobj", from);
    // The word "endobj" may turn up inside a stream: if a stream starts here, look after its endstream.
    const stream = text.slice(from, end < 0 ? undefined : end).search(/>>\s*stream\r?\n/);
    if (stream >= 0) {
      const close = text.indexOf("endstream", from + stream);
      end = close < 0 ? -1 : text.indexOf("endobj", close);
    }
    if (end < 0) break; // this object was cut off, and it is the last one
    objects.set(Number(m[1]), text.slice(from, end));
    start.lastIndex = end;
  }
  return objects;
}

/** Objects packed into object streams (PDF 1.5 and later), as plain ones. */
async function unpack(objects) {
  for (const [num, body] of [...objects]) {
    const dict = dictOf(body);
    if (!/\/Type\s*\/ObjStm\b/.test(dict)) continue;
    objects.delete(num);
    const n = Number(/\/N\s+(\d+)/.exec(dict)?.[1]);
    const first = Number(/\/First\s+(\d+)/.exec(dict)?.[1]);
    const head = />>\s*stream\r?\n/.exec(body);
    if (!n || !first || !head || /\/DecodeParms/.test(dict)) continue;
    let data = toBytes(body.slice(head.index + head[0].length, body.lastIndexOf("endstream")).replace(/\r?\n$/, ""));
    try {
      if (/\/FlateDecode/.test(dict)) data = await inflate(data);
      else if (/\/Filter/.test(dict)) continue;
    } catch (_) { continue; }
    const text = latin1(data);
    const index = text.slice(0, first).trim().split(/\s+/).map(Number);
    for (let i = 0; i < n; i++) {
      const at = index[2 * i + 1], next = i + 1 < n ? index[2 * i + 3] : undefined;
      if (Number.isFinite(at) && !objects.has(index[2 * i])) objects.set(index[2 * i], ` ${text.slice(first + at, next === undefined ? undefined : first + next)}\n`);
    }
  }
}

/**
 * bytes → { bytes, lostFonts }: a new PDF with the pages that are still there, or null when there are none.
 * lostFonts says that a font the pages use was in the missing part, so some of their text cannot be shown.
 * Encrypted files are refused: their objects cannot be read without the key.
 */
export async function salvagePdf(bytes) {
  const text = latin1(bytes);
  if (/\/Encrypt\s+\d+\s+\d+\s+R/.test(text)) return null;
  const objects = scanObjects(text);
  await unpack(objects);
  for (const [num, body] of [...objects]) if (/\/Type\s*\/(?:XRef|Catalog)\b/.test(dictOf(body))) objects.delete(num);

  const found = [...objects].filter(([, body]) => isPage(body)).map(([num]) => num);
  if (!found.length) return null;

  // Reading order: from the page tree where it survived, then the pages it does not mention, as they lie in the file.
  const nodes = [...objects].filter(([, body]) => /\/Type\s*\/Pages\b/.test(dictOf(body)));
  const kids = new Map(nodes.map(([num, body]) => [num, [...(/\/Kids\s*\[([^\]]*)\]/.exec(body)?.[1] || "").matchAll(/(\d+)\s+\d+\s+R/g)].map((k) => Number(k[1]))]));
  const inner = new Set([...kids.values()].flat());
  const order = [], seen = new Set();
  const walk = (num) => {
    if (seen.has(num)) return;
    seen.add(num);
    if (kids.has(num)) kids.get(num).forEach(walk);
    else if (objects.has(num) && isPage(objects.get(num))) order.push(num);
  };
  nodes.map(([num]) => num).filter((num) => !inner.has(num)).forEach(walk);
  found.forEach(walk);

  const fontLists = [...objects.values()].flatMap((body) => {
    const list = valueOf(dictOf(body), "Font");
    return /^\d+\s+\d+\s+R$/.test(list) ? [objects.get(parseInt(list, 10)) ?? list] : [list];
  });
  const lostFonts = fontLists.some((list) => [...list.matchAll(/(\d+)\s+\d+\s+R/g)].some((f) => !objects.has(Number(f[1]))));

  // A flat tree. What a page took from its parents (paper size, resources) is written into the page itself.
  const size = Math.max(...objects.keys()) + 1;
  const root = size, tree = size + 1;
  const inherited = (body, key) => {
    let parent = Number(/\/Parent\s+(\d+)/.exec(body)?.[1]);
    for (let depth = 0; depth < 50 && objects.has(parent); depth++) {
      const node = objects.get(parent);
      const value = valueOf(node, key);
      if (value) return ` /${key} ${value}`;
      parent = Number(/\/Parent\s+(\d+)/.exec(node)?.[1]);
    }
    return key === "MediaBox" ? " /MediaBox [0 0 595 842]" : "";
  };
  for (const num of order) {
    const body = objects.get(num);
    const extra = ["MediaBox", "CropBox", "Rotate", "Resources"].filter((k) => !new RegExp(`/${k}\\b`).test(body)).map((k) => inherited(body, k)).join("");
    objects.set(num, body.replace(/\/Parent\s+\d+\s+\d+\s+R/, "").replace("<<", () => `<< /Parent ${tree} 0 R${extra} `));
  }
  objects.set(root, ` << /Type /Catalog /Pages ${tree} 0 R >>\n`);
  objects.set(tree, ` << /Type /Pages /Count ${order.length} /Kids [ ${order.map((n) => `${n} 0 R`).join(" ")} ] >>\n`);

  const parts = [`${/%PDF-\d\.\d/.exec(text.slice(0, 1024))?.[0] || "%PDF-1.7"}\n%\xe2\xe3\xcf\xd3\n`];
  const at = new Map();
  let pos = parts[0].length;
  for (const [num, body] of objects) {
    const s = `${num} 0 obj${body}endobj\n`;
    at.set(num, pos);
    parts.push(s);
    pos += s.length;
  }
  let table = `xref\n0 ${tree + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= tree; i++) table += at.has(i) ? `${String(at.get(i)).padStart(10, "0")} 00000 n \n` : "0000000000 00000 f \n";
  parts.push(`${table}trailer\n<< /Size ${tree + 1} /Root ${root} 0 R >>\nstartxref\n${pos}\n%%EOF\n`);
  return { bytes: toBytes(parts.join("")), lostFonts };
}
