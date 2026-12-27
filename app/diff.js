// What changed between two texts: line by line, and word by word for documents. No DOM, so the tests can run it in Node.

/**
 * Line diff (Myers' O(ND) algorithm). Returns [{type: "ctx"|"add"|"del", a, b, text}].
 * Equal lines at both ends are set aside first, and each step keeps only its own diagonals in a typed array: a copy
 * of a Map per step took 1.8 GB for two unrelated 4,000-line texts. Past `maxD` differing lines the middle is no
 * longer matched line by line: it comes back as one removed and one added block and the result has `coarse` set.
 */
export function diffLines(a, b, maxD = 4000) {
  let pre = 0, suf = 0;
  const short = Math.min(a.length, b.length);
  while (pre < short && a[pre] === b[pre]) pre++;
  while (suf < short - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const n = a.length - pre - suf, m = b.length - pre - suf;
  const lim = Math.min(n + m, maxD), off = lim + 1;
  const v = new Int32Array(2 * lim + 3), trace = [];
  let found = false;
  outer: for (let d = 0; d <= lim; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2)); // diagonals -d-1 … d+1 as they stood before this step
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[pre + x] === b[pre + y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) { found = true; break outer; }
    }
  }
  const mid = [];
  if (found) {
    // Walk the trace back to produce the edit script.
    let x = n, y = m;
    for (let d = trace.length - 1; d >= 0; d--) {
      const vd = trace[d], at = (k) => vd[k + d + 1];
      const k = x - y;
      const prevK = (k === -d || (k !== d && at(k - 1) < at(k + 1))) ? k + 1 : k - 1;
      const prevX = at(prevK), prevY = prevX - prevK;
      while (x > prevX && y > prevY) { mid.push({ type: "ctx", a: pre + x - 1, b: pre + y - 1, text: a[pre + x - 1] }); x--; y--; }
      if (d > 0) {
        if (x === prevX) { mid.push({ type: "add", b: pre + y - 1, text: b[pre + y - 1] }); y--; }
        else { mid.push({ type: "del", a: pre + x - 1, text: a[pre + x - 1] }); x--; }
      }
    }
    mid.reverse();
  } else {
    for (let i = 0; i < n; i++) mid.push({ type: "del", a: pre + i, text: a[pre + i] });
    for (let j = 0; j < m; j++) mid.push({ type: "add", b: pre + j, text: b[pre + j] });
  }
  const ops = [];
  for (let i = 0; i < pre; i++) ops.push({ type: "ctx", a: i, b: i, text: a[i] });
  for (const o of mid) ops.push(o);
  for (let i = 0; i < suf; i++) ops.push({ type: "ctx", a: pre + n + i, b: pre + m + i, text: a[pre + n + i] });
  if (!found) ops.coarse = true;
  return ops;
}

// ---------- documents ----------

const LIGATURES = ["ff", "fi", "fl", "ffi", "ffl", "st", "st"];
/** What two words must share to count as the same: ligatures, soft hyphens and the kind of hyphen do not matter, but 10² is not 102 and "re-sign" is not "resign". */
const keyOf = (word) => word.normalize("NFC").replace(/[\ufb00-\ufb06]/g, (c) => LIGATURES[c.charCodeAt(0) - 0xfb00]).replace(/\u00ad/g, "").replace(/[\u2010\u2011]/g, "-");

/**
 * The lines of a document ({ page, text }) as one run of words ({ text, key, page }), so that a paragraph may break into
 * lines in another place. A word cut at the end of a line is put together again. One of the two first or
 * last lines that repeats on at least half of the pages (a header, "Page 3" with a number that grows with the page) is
 * taken once: otherwise it would land in the middle of a sentence whenever the text moves to another page. Lines that
 * differ in any other number are never taken for a header, so a changed amount cannot get lost: a page number has to
 * grow with the page (on at least three pages, unless it is the page's own number) and in every line of its kind, and a repeated line must be the only
 * repeated one of its kind.
 */
export function documentWords(lines) {
  // The line as it is, and once per number in it, with that number written as its distance from the page number.
  // `kind` is what is left without the number, `pages` how many pages it takes: two when the number is the page's own.
  const looks = ({ page, text }) => [{ key: text, kind: `=${text.replace(/\d+/g, "\0")}`, pages: 2 }, ...[...text.matchAll(/\d{1,5}/g)].map((m) => {
    const kind = `${text.slice(0, m.index)}\0${text.slice(m.index + m[0].length)}`;
    return { key: `${kind}\0${m[0] - page}`, kind: `#${kind}\0${m.index}`, pages: Number(m[0]) === page ? 2 : 3 };
  })];
  const edges = new Map(), byPage = new Map();
  lines.forEach((l, i) => { const p = byPage.get(l.page); if (p) p.push(i); else byPage.set(l.page, [i]); });
  for (const at of byPage.values()) for (const i of new Set([...at.slice(0, 2), ...at.slice(-2)])) for (const { key, kind, pages } of looks(lines[i])) {
    if (!edges.has(key)) edges.set(key, { kind, pages, at: [] });
    edges.get(key).at.push(i);
  }
  const onPages = (at) => new Set(at.map((i) => lines[i].page)).size;
  const rivals = new Map(); // how many different lines of one kind there are; single ones count only for page numbers
  for (const { kind, pages, at } of edges.values()) if (kind[0] === "#" || onPages(at) > 1) rivals.set(kind, (rivals.get(kind) || 0) + 1);
  const once = [], skip = new Set();
  for (const { kind, pages, at } of edges.values()) {
    if (onPages(at) < Math.max(pages, byPage.size / 2) || rivals.get(kind) > 1) continue;
    if (!at.some((i) => skip.has(i))) once.push(at[0]);
    at.forEach((i) => skip.add(i));
  }
  const words = [];
  let cut = false;
  const add = ({ page, text }, joins) => {
    text.split(/\s+/).filter(Boolean).forEach((w, n) => {
      const last = words[words.length - 1];
      if (joins && cut && n === 0 && /^\p{Ll}/u.test(w)) {
        // the hyphen may belong to the word or only to the end of the line: compareWords() decides by the other text
        last.whole = keyOf(last.text.replace(/[-\u2010\u00ad]$/, "") + w);
        last.text += w;
        last.key = keyOf(last.text);
      } else words.push({ text: w, key: keyOf(w), page });
    });
    cut = /\p{L}[-\u2010\u00ad]$/u.test(text);
  };
  for (const i of once.sort((a, b) => a - b)) add(lines[i], false);
  cut = false;
  lines.forEach((l, i) => { if (!skip.has(i)) add(l, true); });
  return words;
}

/**
 * Word by word: a list of { type: "same" | "change", del, add, same }, each a list of words from documentWords().
 * One or two equal words between two longer changes ("of the") join them, so a rewritten sentence reads as one change.
 * null when the texts differ in too many places to match words.
 */
export function compareWords(a, b, maxD = 6000) {
  const keys = (words, others) => {
    const there = new Set(others.flatMap((w) => (w.whole ? [w.whole] : [w.key])));
    return words.map((w) => (w.whole && (there.has(w.whole) || !there.has(w.key)) ? w.whole : w.key));
  };
  const ops = diffLines(keys(a, b), keys(b, a), maxD);
  if (ops.coarse) return null;
  const parts = [];
  for (const o of ops) {
    const type = o.type === "ctx" ? "same" : "change";
    let last = parts[parts.length - 1];
    if (last?.type !== type) parts.push(last = { type, del: [], add: [], same: [] });
    if (o.type === "ctx") { last.same.push(b[o.b]); (last.old ||= []).push(a[o.a]); } else if (o.type === "add") last.add.push(b[o.b]); else last.del.push(a[o.a]);
  }
  const big = (p) => p?.type === "change" && p.del.length + p.add.length >= 3;
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i], last = out[out.length - 1];
    if (p.type === "same" && p.same.length <= 2 && big(last) && big(parts[i + 1])) {
      last.del.push(...p.old, ...parts[i + 1].del);
      last.add.push(...p.same, ...parts[i + 1].add);
      i++;
    } else out.push(p);
  }
  return out.map(({ type, del, add, same }) => ({ type, del, add, same }));
}
