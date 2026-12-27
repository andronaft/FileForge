// Smaller PNGs: at most 256 colours chosen for the picture, one byte or less per dot instead of four.
// No DOM and no libraries, so the tests can run it in Node.

// How much a difference in each channel matters to the eye (red, green, blue, opacity).
const WR = 0.5, WG = 1, WB = 0.35, WA = 1;

/** Dots as numbers, with fully transparent ones made equal whatever colour hides in them. */
const packed = (px, i) => (px[i + 3] ? (px[i] | (px[i + 1] << 8) | (px[i + 2] << 16) | (px[i + 3] << 24)) >>> 0 : 0);

/** The colours of the picture if there are no more than `max`, otherwise null. */
export function exactColours(px, max = 256) {
  const seen = new Set();
  let last = -1;
  for (let i = 0; i < px.length; i += 4) {
    const c = packed(px, i);
    if (c === last) continue;
    last = c;
    seen.add(c);
    if (seen.size > max) return null;
  }
  return [...seen].map((c) => [c & 255, (c >> 8) & 255, (c >> 16) & 255, c >>> 24]);
}

/** Up to `max` colours that stand in for all colours of the picture: [r, g, b, a] each. */
export function chooseColours(px, max = 256) {
  // Count the colours, near ones together. Colours are taken times their opacity, so faint dots matter less.
  const bins = new Map();
  let clear = false, solid = false;
  for (let i = 0; i < px.length; i += 4) {
    if (!px[i + 3]) { clear = true; continue; } // empty dots get a colour of their own
    if (px[i + 3] === 255) solid = true;
    const a = px[i + 3], k = a / 255, r = px[i] * k, g = px[i + 1] * k, b = px[i + 2] * k;
    const key = ((r >> 3) << 15) | ((g >> 2) << 9) | ((b >> 3) << 4) | (a >> 4);
    const bin = bins.get(key);
    if (bin) { bin[0] += r; bin[1] += g; bin[2] += b; bin[3] += a; bin[4]++; } else bins.set(key, [r, g, b, a, 1]);
  }
  if (clear) max--;
  const n = bins.size, pts = new Float32Array(n * 5);
  let at = 0;
  for (const [r, g, b, a, w] of bins.values()) { pts.set([r / w * WR, g / w * WG, b / w * WB, a / w * WA, w], at); at += 5; }

  // Cut the set of colours in two where it spreads the most, until there are enough parts.
  const order = Uint32Array.from({ length: n }, (_, i) => i);
  const measure = (from, to) => {
    const sum = [0, 0, 0, 0], sq = [0, 0, 0, 0];
    let w = 0;
    for (let i = from; i < to; i++) {
      const p = order[i] * 5, m = pts[p + 4];
      w += m;
      for (let c = 0; c < 4; c++) { sum[c] += pts[p + c] * m; sq[c] += pts[p + c] ** 2 * m; }
    }
    const spread = sum.map((s, c) => sq[c] - (s * s) / w), axis = spread.indexOf(Math.max(...spread));
    return { from, to, mean: sum.map((s) => s / w), axis, spread: to - from > 1 ? spread[axis] : 0 };
  };
  const boxes = [measure(0, n)];
  while (boxes.length < max) {
    let pick = 0;
    for (let i = 1; i < boxes.length; i++) if (boxes[i].spread > boxes[pick].spread) pick = i;
    const { from, to, mean, axis, spread } = boxes[pick];
    if (spread < 1e-3) break;
    let cut = from;
    for (let i = from; i < to; i++) if (pts[order[i] * 5 + axis] < mean[axis]) { const t = order[i]; order[i] = order[cut]; order[cut++] = t; }
    if (cut === from || cut === to) { boxes[pick].spread = 0; continue; }
    boxes[pick] = measure(from, cut);
    boxes.push(measure(cut, to));
  }

  // Move every chosen colour to the middle of the colours that are nearest to it, a few times.
  const k = boxes.length, mid = new Float32Array(k * 4);
  boxes.forEach((b, i) => mid.set(b.mean, i * 4));
  for (let round = 0; round < 4; round++) {
    const sum = new Float64Array(k * 5);
    for (let p = 0; p < pts.length; p += 5) {
      const j = nearest(mid, k, pts[p], pts[p + 1], pts[p + 2], pts[p + 3]) * 5, w = pts[p + 4];
      for (let c = 0; c < 4; c++) sum[j + c] += pts[p + c] * w;
      sum[j + 4] += w;
    }
    for (let j = 0; j < k; j++) if (sum[j * 5 + 4]) for (let c = 0; c < 4; c++) mid[j * 4 + c] = sum[j * 5 + c] / sum[j * 5 + 4];
  }
  const out = new Map();
  for (let j = 0; j < k; j++) {
    const seen = Math.round(mid[j * 4 + 3] / WA), a = seen > 250 ? 255 : Math.max(1, seen), full = a ? 255 / a : 0;
    const rgba = [mid[j * 4] / WR * full, mid[j * 4 + 1] / WG * full, mid[j * 4 + 2] / WB * full, a].map((v) => Math.max(0, Math.min(255, Math.round(v))));
    out.set(rgba.join(), rgba);
  }
  const colours = [...out.values()];
  if (solid && !colours.some((c) => c[3] === 255)) colours.reduce((x, y) => (y[3] > x[3] ? y : x))[3] = 255;
  return clear ? [...colours, [0, 0, 0, 0]] : colours;
}

function nearest(mid, k, r, g, b, a) {
  let best = 0, least = Infinity;
  for (let j = 0, p = 0; j < k; j++, p += 4) {
    let d = (mid[p + 1] - g) ** 2;
    if (d >= least) continue;
    d += (mid[p] - r) ** 2 + (mid[p + 2] - b) ** 2 + (mid[p + 3] - a) ** 2;
    if (d < least) { least = d; best = j; }
  }
  return best;
}

/** One palette number per dot. Solid dots only get solid colours, empty dots only the empty one. Rounding errors are passed on to the neighbours, so smooth areas do not break into steps. */
export function mapColours(px, width, height, colours, spreadErrors = true) {
  // Solid colours first, so that a solid dot can look at the first few only.
  const order = colours.map((_, i) => i).sort((x, y) => (colours[y][3] === 255) - (colours[x][3] === 255));
  const solid = colours.filter((c) => c[3] === 255).length, empty = colours.findIndex((c) => c[3] === 0);
  const k = colours.length, mid = new Float32Array(k * 4), pal = new Float32Array(k * 4);
  order.forEach((from, j) => {
    const [r, g, b, a] = colours[from], o = a / 255;
    pal.set([r * o, g * o, b * o, a], j * 4);
    mid.set([r * o * WR, g * o * WG, b * o * WB, a * WA], j * 4);
  });
  const known = new Int16Array(1 << 21).fill(-1); // nearest colour, remembered for 6 bits per colour and 3 of opacity
  const out = new Uint8Array(width * height);
  let now = new Float32Array((width + 2) * 4), next = new Float32Array((width + 2) * 4);
  const cap = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
  for (let y = 0; y < height; y++) {
    const step = y & 1 ? -1 : 1; // every other row runs backwards, which hides the pattern
    for (let n = 0, x = step > 0 ? 0 : width - 1; n < width; n++, x += step) {
      const i = (y * width + x) * 4, e = (x + 1) * 4, a0 = px[i + 3], o = a0 / 255;
      if (!a0 && empty >= 0) { out[y * width + x] = empty; continue; }
      const r = cap(px[i] * o + now[e]), g = cap(px[i + 1] * o + now[e + 1]), b = cap(px[i + 2] * o + now[e + 2]), a = a0 === 0 || a0 === 255 ? a0 : cap(a0 + now[e + 3]);
      const key = ((r >> 2) << 15) | ((g >> 2) << 9) | ((b >> 2) << 3) | (a0 === 255 ? 7 : Math.min(6, a >> 5));
      let j = known[key];
      if (j < 0) j = known[key] = nearest(mid, a0 === 255 && solid ? solid : k, r * WR, g * WG, b * WB, a * WA);
      out[y * width + x] = order[j];
      if (!spreadErrors) continue;
      for (let c = 0; c < 4; c++) {
        // A little less than the whole error, and never a big one: that would leave specks beside sharp edges.
        let err = ((c === 0 ? r : c === 1 ? g : c === 2 ? b : a) - pal[j * 4 + c]) * 0.6;
        if (err > 24) err = 24; else if (err < -24) err = -24;
        if (!err) continue;
        now[e + 4 * step + c] += err * 7 / 16;
        next[e - 4 * step + c] += err * 3 / 16;
        next[e + c] += err * 5 / 16;
        next[e + 4 * step + c] += err / 16;
      }
    }
    [now, next] = [next, now];
    next.fill(0);
  }
  return out;
}

const CRC = Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n; });
function chunk(name, data) {
  const out = new Uint8Array(12 + data.length), v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = name.charCodeAt(i);
  out.set(data, 8);
  let c = 0xffffffff;
  for (let i = 4; i < 8 + data.length; i++) c = CRC[(c ^ out[i]) & 255] ^ (c >>> 8);
  v.setUint32(8 + data.length, (c ^ 0xffffffff) >>> 0);
  return out;
}

/** The PNG file for a palette picture. */
export async function writePng(index, width, height, colours) {
  // See-through colours first: the list of opacities may then stop at the last of them.
  const order = colours.map((_, i) => i).sort((a, b) => (colours[a][3] === 255) - (colours[b][3] === 255));
  const place = new Uint8Array(256);
  order.forEach((from, to) => { place[from] = to; });
  const clear = colours.filter((c) => c[3] < 255).length;
  const bits = colours.length <= 2 ? 1 : colours.length <= 4 ? 2 : colours.length <= 16 ? 4 : 8;
  const row = Math.ceil((width * bits) / 8), raw = new Uint8Array((row + 1) * height);
  for (let y = 0; y < height; y++) {
    const at = y * (row + 1) + 1;
    for (let x = 0; x < width; x++) raw[at + ((x * bits) >> 3)] |= place[index[y * width + x]] << (8 - bits - ((x * bits) & 7));
  }
  const packedRows = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
  const head = new Uint8Array(13), hv = new DataView(head.buffer);
  hv.setUint32(0, width); hv.setUint32(4, height);
  head.set([bits, 3, 0, 0, 0], 8);
  return new Blob([
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10), chunk("IHDR", head),
    chunk("PLTE", Uint8Array.from(order.flatMap((i) => colours[i].slice(0, 3)))),
    ...(clear ? [chunk("tRNS", Uint8Array.from(order.slice(0, clear).map((i) => colours[i][3])))] : []),
    chunk("IDAT", packedRows), chunk("IEND", new Uint8Array(0)),
  ], { type: "image/png" });
}

/**
 * Would plain nearest colours show as steps in a smooth area? Compares the average colour of 8 × 8 squares before and
 * after; returns the share of squares that moved by more than two levels of 255.
 */
export function stepsShown(px, index, width, height, colours) {
  let moved = 0, all = 0;
  for (let y = 0; y + 8 <= height; y += 8) for (let x = 0; x + 8 <= width; x += 8) {
    let r = 0, g = 0, b = 0;
    for (let v = 0; v < 8; v++) for (let at = (y + v) * width + x, end = at + 8; at < end; at++) {
      const c = colours[index[at]], o = px[4 * at + 3] / 255, q = c[3] / 255;
      r += px[4 * at] * o - c[0] * q; g += px[4 * at + 1] * o - c[1] * q; b += px[4 * at + 2] * o - c[2] * q;
    }
    all++;
    if (Math.max(Math.abs(r), Math.abs(g), Math.abs(b)) > 128) moved++;
  }
  return all ? moved / all : 0;
}

/** One palette number per dot when the palette holds every colour of the picture. */
function exactIndex(px, colours) {
  const place = new Map(colours.map(([r, g, b, a], i) => [(r | (g << 8) | (b << 16) | (a << 24)) >>> 0, i]));
  return Uint8Array.from({ length: px.length / 4 }, (_, i) => place.get(packed(px, 4 * i)));
}

/** RGBA dots → a PNG with at most `max` colours. Returns { blob, colours, exact }: exact when no colour was changed. */
export async function smallPng(px, width, height, max = 256) {
  const exact = exactColours(px, max), colours = exact || chooseColours(px, max);
  // Spreading the errors costs bytes, so it is used only for pictures that need it.
  let index = exact ? exactIndex(px, colours) : mapColours(px, width, height, colours, false);
  const steps = exact ? 0 : stepsShown(px, index, width, height, colours);
  if (steps > 0.02) index = mapColours(px, width, height, colours, true);
  return { blob: await writePng(index, width, height, colours), colours: colours.length, exact: !!exact, steps };
}
