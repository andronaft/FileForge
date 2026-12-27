// Fits a picture into a number of bytes. No DOM, so the tests can run it in Node.

const ENOUGH = 1200; // the longest side that a photo keeps before its quality drops below GOOD
const GOOD = 45, POOR = 20;

/**
 * The best picture of at most `limit` bytes. `encode(width, height, quality)` returns a promise of a blob.
 * Fewer pixels at a decent quality look better than all pixels at a poor one: a 4000 px photo in 100 KB scored 0.90
 * (SSIM, seen at 1600 px) with every pixel at quality 6, and 0.96 with 1600 px at quality 53. So a large picture gets
 * smaller first, down to 1200 px; then the quality goes down to 20; then the picture shrinks further.
 * Returns { blob, width, height, quality } or null when even 64 px do not fit.
 */
export async function fitPicture({ width, height, limit, quality, encode }) {
  const long = Math.max(width, height), top = Math.max(1, Math.round(quality));
  const at = async (scale, q) => {
    const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
    const blob = await encode(w, h, q);
    return blob.size <= limit ? { blob, width: w, height: h, quality: q } : null;
  };
  /** The highest quality from `low` to `top` that fits at this scale. */
  const bestQuality = async (scale, low) => {
    let lo = Math.min(low, top), hi = top, best = null;
    while (lo <= hi) {
      const q = (lo + hi) >> 1, got = await at(scale, q);
      if (got) { best = got; lo = q + 1; } else hi = q - 1;
    }
    return best;
  };
  /** The largest scale between `from` (fits) and `to` (does not) at quality `q`, to within 2%. */
  const largest = async (from, to, q) => {
    while (to / from > 1.02) {
      const mid = Math.sqrt(from * to);
      if (await at(mid, q)) from = mid; else to = mid;
    }
    return from;
  };
  const good = Math.min(GOOD, top), poor = Math.min(POOR, top);
  if (await at(1, good)) return bestQuality(1, good);
  const floor = Math.min(1, ENOUGH / long);
  if (floor < 1 && await at(floor, good)) return bestQuality(await largest(floor, 1, good), good);
  if (await at(floor, poor)) return bestQuality(floor, poor);
  let small = floor;
  while (small * long > 64) {
    const before = small;
    small = Math.max(small * 0.7, 64 / long);
    if (await at(small, poor)) return bestQuality(await largest(small, before, poor), poor);
  }
  return null;
}
