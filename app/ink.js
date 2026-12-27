// Lifts pen strokes and stamps off a photo of paper. No DOM, so the tests can run it in Node.

/**
 * Make the paper transparent in place and keep the ink. `img` is { data, width, height } (RGBA). The paper's colour is
 * measured in small cells all over the picture, so a shadow or a yellow lamp does not leave a grey patch. Pale marks,
 * such as the ruled lines of a notebook, go when the ink is much darker. A picture that is already transparent stays
 * as it is. Returns how many pixels keep some ink.
 */
export function liftInk(img) {
  const { width: W, height: H, data: d } = img;
  let clear = 0;
  for (let p = 3; p < d.length; p += 4) if (d[p] < 128) clear++;
  if (clear > W * H * 0.05) return W * H - clear;
  const cell = Math.max(8, Math.round(Math.max(W, H) / 24)), gw = Math.ceil(W / cell), gh = Math.ceil(H / cell);
  const hist = new Uint32Array(gw * gh * 3 * 64), count = new Uint32Array(gw * gh);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = (y * W + x) * 4, g = ((y / cell) | 0) * gw + ((x / cell) | 0);
    count[g]++;
    for (let c = 0; c < 3; c++) hist[(g * 3 + c) * 64 + (d[p + c] >> 2)]++;
  }
  // the paper is the bright part of each cell: its 80th percentile, then a smooth surface over the cells
  let paper = new Float32Array(gw * gh * 3);
  for (let g = 0; g < gw * gh; g++) for (let c = 0; c < 3; c++) {
    let acc = 0, b = 0;
    for (; b < 63; b++) { acc += hist[(g * 3 + c) * 64 + b]; if (acc >= count[g] * 0.8) break; }
    paper[g * 3 + c] = b * 4 + 2;
  }
  const smooth = new Float32Array(paper.length);
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) for (let c = 0; c < 3; c++) {
    let s = 0, n = 0;
    for (let y = Math.max(0, gy - 1); y <= Math.min(gh - 1, gy + 1); y++) for (let x = Math.max(0, gx - 1); x <= Math.min(gw - 1, gx + 1); x++) { s += paper[(y * gw + x) * 3 + c]; n++; }
    smooth[(gy * gw + gx) * 3 + c] = s / n;
  }
  paper = smooth;
  const at = (x, y, c) => {
    const fx = Math.max(0, Math.min(gw - 1, x / cell - 0.5)), fy = Math.max(0, Math.min(gh - 1, y / cell - 0.5));
    const x0 = fx | 0, y0 = fy | 0, x1 = Math.min(gw - 1, x0 + 1), y1 = Math.min(gh - 1, y0 + 1), ax = fx - x0, ay = fy - y0;
    return (paper[(y0 * gw + x0) * 3 + c] * (1 - ax) + paper[(y0 * gw + x1) * 3 + c] * ax) * (1 - ay)
      + (paper[(y1 * gw + x0) * 3 + c] * (1 - ax) + paper[(y1 * gw + x1) * 3 + c] * ax) * ay;
  };
  // how much darker than the paper a dot is, in the channel that shows it best (red for blue ink, green for a red stamp)
  const dark = new Float32Array(W * H), tally = new Uint32Array(101);
  let marks = 0;
  for (let y = 0, i = 0; y < H; y++) for (let x = 0; x < W; x++, i++) {
    let v = 0;
    for (let c = 0; c < 3; c++) v = Math.max(v, 1 - d[i * 4 + c] / Math.max(1, at(x, y, c)));
    dark[i] = v;
    if (v > 0.15) { tally[Math.min(100, Math.round(v * 100))]++; marks++; }
  }
  let peak = 100, seen = 0;
  for (; peak > 15; peak--) { seen += tally[peak]; if (seen >= marks * 0.1) break; }
  const lo = Math.max(0.12, peak / 100 * 0.3), hi = Math.max(lo + 0.08, peak / 100 * 0.75);
  let kept = 0;
  for (let y = 0, i = 0; y < H; y++) for (let x = 0; x < W; x++, i++) {
    const p = i * 4, a = Math.max(0, Math.min(1, (dark[i] - lo) / (hi - lo)));
    if (!a || !marks) { d[p + 3] = 0; continue; }
    kept++;
    // an edge dot is a mix of ink and paper: take the paper out of it
    for (let c = 0; c < 3; c++) d[p + c] = Math.max(0, Math.min(255, Math.round((d[p + c] - (1 - a) * at(x, y, c)) / a)));
    d[p + 3] = Math.round(d[p + 3] * a);
  }
  return kept;
}
