// Where the pages go when several share one sheet. No DOM and no libraries, so the tests can run it in Node.

const GRIDS = { 1: [[1, 1]], 2: [[2, 1], [1, 2]], 4: [[2, 2]], 6: [[3, 2], [2, 3]], 9: [[3, 3]], 16: [[4, 4]] };

/**
 * The grid and sheet orientation that keep the pages largest.
 * `page` and `sheet` are [width, height] in points, `sheet` upright; `orient` is auto, portrait or landscape.
 * Returns { cols, rows, sheet: [w, h], cell: [w, h], scale }.
 */
export function nupLayout(n, page, sheet, { orient = "auto", margin = 0, gap = 0 } = {}) {
  const turned = [sheet[1], sheet[0]];
  const sheets = orient === "portrait" ? [sheet] : orient === "landscape" ? [turned] : [sheet, turned];
  let best = null;
  for (const [sw, sh] of sheets) for (const [cols, rows] of GRIDS[n]) {
    const cell = [(sw - 2 * margin - (cols - 1) * gap) / cols, (sh - 2 * margin - (rows - 1) * gap) / rows];
    const scale = Math.min(cell[0] / page[0], cell[1] / page[1]);
    // a hair of tolerance: with equal results the upright sheet stays
    if (!best || scale > best.scale * 1.0001) best = { cols, rows, sheet: [sw, sh], cell, scale };
  }
  return best;
}
