// Pixels of a picture that a PDF keeps without loss (FlateDecode, the way a PNG or a screenshot gets into a PDF).
// Compress PDF turns them into JPEGs. No DOM and no libraries, so the tests can run it in Node.

export async function inflate(bytes) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
  const out = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out.push(value);
  }
  return new Uint8Array(await new Blob(out).arrayBuffer());
}

/** Undo the row predictor: 1 none, 2 TIFF, 10–15 PNG (each row says which one it used). 8 bits per channel only. */
export function unpredict(data, predictor, channels, width) {
  const row = width * channels;
  if (predictor <= 1) return data;
  if (predictor === 2) {
    const out = data.slice();
    for (let y = 0; y + row <= out.length; y += row) for (let x = channels; x < row; x++) out[y + x] += out[y + x - channels];
    return out;
  }
  const rows = Math.floor(data.length / (row + 1));
  const out = new Uint8Array(rows * row);
  for (let y = 0; y < rows; y++) {
    const type = data[y * (row + 1)], from = y * (row + 1) + 1, to = y * row;
    for (let x = 0; x < row; x++) {
      const a = x >= channels ? out[to + x - channels] : 0;
      const b = y ? out[to + x - row] : 0;
      const c = y && x >= channels ? out[to + x - row - channels] : 0;
      let p = 0;
      if (type === 1) p = a;
      else if (type === 2) p = b;
      else if (type === 3) p = (a + b) >> 1;
      else if (type === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[to + x] = data[from + x] + p;
    }
  }
  return out;
}

/** Grey or RGB samples → RGBA for a canvas; null when there are fewer of them than the size needs. */
export function toRgba(samples, channels, width, height) {
  const n = width * height;
  if (samples.length < n * channels) return null;
  const out = new Uint8ClampedArray(n * 4);
  for (let i = 0, s = 0, d = 0; i < n; i++, d += 4) {
    out[d] = samples[s];
    out[d + 1] = samples[channels === 3 ? s + 1 : s];
    out[d + 2] = samples[channels === 3 ? s + 2 : s];
    out[d + 3] = 255;
    s += channels;
  }
  return out;
}
