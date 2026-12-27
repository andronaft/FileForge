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
  const slack = (p) => 0.04 * Math.min(Math.max(0, p), Math.max(0, width - p));
  return [Math.max(0, lo - slack(lo)), Math.min(width, hi + slack(hi))];
}

const plain = (s) => s.toLowerCase().replace(/\s/g, " ");

/**
 * Every [from, to) of `q` (lower case, single spaces) in a line. Spaced-out letters ("M a r g a r e t") count too,
 * when most of the letters stand apart: a gap inside ordinary words must not make a match.
 */
export function findIn(text, q) {
  const out = [], hay = plain(text);
  for (let at = hay.indexOf(q); at >= 0; at = hay.indexOf(q, at + q.length)) out.push([at, at + q.length]);
  const letters = [...q.replace(/ /g, "")];
  if (letters.length < 3) return out;
  const loose = new RegExp(letters.map((c) => c.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&")).join(" *"), "g"), own = q.split(" ").length - 1;
  for (const m of hay.matchAll(loose)) {
    const from = m.index, to = from + m[0].length;
    if (m[0].split(/ +/).length - 1 - own >= (letters.length - 1) * 0.7 && !out.some(([a, b]) => a < to && b > from)) out.push([from, to]);
  }
  return out;
}

/** `q` broken over two lines, at a space or with a hyphen: [[start in the upper line, end in the lower line]] or []. */
export function findAcross(upper, lower, q) {
  const a = plain(upper).trimEnd(), b = plain(lower), skip = b.length - b.trimStart().length, rest = b.trimStart(), hyphen = /[-\u00ad\u2010]$/.test(a);
  for (let i = 1; i < q.length; i++) {
    const left = q.slice(0, i).trimEnd(), right = q.slice(i).trimStart();
    if (!right || !rest.startsWith(right)) continue;
    const atSpace = q[i] === " " || q[i - 1] === " ";
    if ((atSpace || q[i - 1] === "-") && a.endsWith(left)) return [[a.length - left.length, skip + right.length]];
    if (hyphen && !atSpace && a.slice(0, -1).endsWith(left)) return [[a.length - 1 - left.length, skip + right.length]];
  }
  return [];
}
