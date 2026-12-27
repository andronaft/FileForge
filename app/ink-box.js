/**
 * Bounding box of what is printed on a rendered page (RGBA pixels), in pixels, or null for a blank page.
 *
 * Anything darker than 235 counts. On clean white paper a pale tint counts too (a grey table header, a light card),
 * as long as it is at least `RUN` pixels wide: single pale pixels are dust or JPEG noise. On grey paper, a scan, the
 * paper itself is a pale tint, so there only darker pixels count.
 */
const RUN = 6;

export function inkBoxOf(d, w, h) {
  const light = (i) => Math.min(d[i], d[i + 1], d[i + 2]);
  const edge = [];
  for (let x = 0; x < w; x++) edge.push(light(x * 4), light(((h - 1) * w + x) * 4));
  for (let y = 0; y < h; y++) edge.push(light(y * w * 4), light((y * w + w - 1) * 4));
  edge.sort((a, b) => a - b);
  const pale = edge[edge.length >> 1] >= 253 ? 250 : 235;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  const add = (from, to, y) => { if (from < x0) x0 = from; if (to > x1) x1 = to; if (y < y0) y0 = y; if (y > y1) y1 = y; };
  for (let y = 0; y < h; y++) {
    let start = -1;
    for (let x = 0; x <= w; x++) {
      const v = x < w ? light((y * w + x) * 4) : 255;
      if (v < 235) add(x, x, y);
      if (v < pale) { if (start < 0) start = x; } else if (start >= 0) { if (x - start >= RUN) add(start, x - 1, y); start = -1; }
    }
  }
  return x1 < 0 ? null : { x0, y0, x1: x1 + 1, y1: y1 + 1 };
}
