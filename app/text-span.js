// Where a word stands inside a longer piece of text of a PDF. No DOM, so the tests can run it in Node.

const FONTS = ["Arial, Helvetica, sans-serif", "'Times New Roman', Times, serif", "'Courier New', monospace"];

/**
 * [start, end] of the letters from..to of `text`, measured along the line. Only the width of the whole piece is known,
 * not the font's letter widths. So the place is worked out with several usual fonts, once with the difference spread
 * over all letters and once over the spaces (justified text), and the widest span is taken. Far from both ends of the
 * piece an unusual font may be off by more, so the span grows a little there. `measure(font, text)` gives the width
 * of a text at size 1; `size` is the font size.
 */
export function textSpan(text, from, to, width, size, measure) {
  const spaces = (s) => s.split(/\s/).length - 1;
  let lo = width * from / text.length, hi = width * to / text.length;
  for (const font of FONTS) {
    const all = measure(font, text) || 1, gaps = spaces(text);
    for (const byGaps of gaps ? [false, true] : [false]) {
      const at = (n) => {
        const w = measure(font, text.slice(0, n));
        return byGaps ? w * size + (width - all * size) * spaces(text.slice(0, n)) / gaps : width * w / all;
      };
      lo = Math.min(lo, at(from)); hi = Math.max(hi, at(to));
    }
  }
  const slack = (p) => 0.02 * Math.min(Math.max(0, p), Math.max(0, width - p));
  return [Math.max(0, lo - slack(lo)), Math.min(width, hi + slack(hi))];
}
