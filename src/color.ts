// Colour-type reduction, transparency keys, and palette ordering.

export interface ColourEntry {
  rgba: [number, number, number, number];
  word: number;
  count: number;
  firstIdx: number;
}

export interface ColourAnalysis {
  opaque: boolean;
  grey: boolean;
  colours: ColourEntry[] | null;
}

function wordsOf(rgba: Uint8Array): Uint32Array {
  const offset = rgba.byteOffset;
  if (offset % 4 === 0) {
    return new Uint32Array(rgba.buffer, offset, rgba.length >>> 2);
  }
  return new Uint32Array(rgba.slice().buffer);
}

/**
 * Analyse pixel characteristics: opacity, greyscale, and unique colours (if <= 256).
 */
export function analyseRgba(rgba: Uint8Array): ColourAnalysis {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, { count: number; first: number }>();
  let tooMany = false;

  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!tooMany) {
      const c = u32[i];
      const entry = counts.get(c);
      if (entry === undefined) {
        if (counts.size === 256) {
          tooMany = true;
        } else {
          counts.set(c, { count: 1, first: i });
        }
      } else {
        entry.count++;
      }
    }
  }

  if (tooMany) {
    return { opaque, grey, colours: null };
  }

  const colours: ColourEntry[] = [...counts.entries()].map(([word, { count, first }]) => {
    const b = new Uint8Array(Uint32Array.of(word).buffer);
    return {
      rgba: [b[0], b[1], b[2], b[3]],
      word,
      count,
      firstIdx: first,
    };
  });

  return { opaque, grey, colours };
}

/**
 * Check if a single transparent colour key can represent all transparency.
 */
export function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  const len = rgba.length;
  for (let d = 0; d < len; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null; // Partial transparency cannot use key
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null; // Multiple transparent colors
  }
  if (key === -1) return null; // Fully opaque image

  // Verify that no opaque pixel shares this value
  for (let d = 0; d < len; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/**
 * Extract channel samples for colour types 0, 2, 4, 6.
 */
export function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

export type PaletteStrategy = 'count' | 'luminance' | 'occurrence' | 'adjacency';

/**
 * Compute adjacency matrix for colours to build greedy chaining order.
 */
function adjacencyOrder(rgba: Uint8Array, colours: ColourEntry[], width: number, height: number): ColourEntry[] {
  const u32 = wordsOf(rgba);
  const colorMap = new Map<number, number>();
  colours.forEach((c, idx) => colorMap.set(c.word, idx));
  const numColours = colours.length;
  // Symmetric co-occurrence matrix
  const matrix = new Int32Array(numColours * numColours);

  // Sample adjacencies horizontally and vertically
  for (let y = 0; y < height; y++) {
    const rowStart = y * width;
    for (let x = 0; x < width - 1; x++) {
      const c1 = colorMap.get(u32[rowStart + x])!;
      const c2 = colorMap.get(u32[rowStart + x + 1])!;
      if (c1 !== c2) {
        matrix[c1 * numColours + c2]++;
        matrix[c2 * numColours + c1]++;
      }
    }
  }
  for (let y = 0; y < height - 1; y++) {
    const r1 = y * width;
    const r2 = (y + 1) * width;
    for (let x = 0; x < width; x++) {
      const c1 = colorMap.get(u32[r1 + x])!;
      const c2 = colorMap.get(u32[r2 + x])!;
      if (c1 !== c2) {
        matrix[c1 * numColours + c2]++;
        matrix[c2 * numColours + c1]++;
      }
    }
  }

  // Greedy TSP-like path through colors
  const visited = new Uint8Array(numColours);
  const order: number[] = [];

  // Start with the most frequent color
  let bestStart = 0;
  let maxCount = -1;
  for (let i = 0; i < numColours; i++) {
    if (colours[i].count > maxCount) {
      maxCount = colours[i].count;
      bestStart = i;
    }
  }

  let curr = bestStart;
  visited[curr] = 1;
  order.push(curr);

  while (order.length < numColours) {
    let next = -1;
    let maxWeight = -1;
    const rowOffset = curr * numColours;
    for (let j = 0; j < numColours; j++) {
      if (!visited[j] && matrix[rowOffset + j] > maxWeight) {
        maxWeight = matrix[rowOffset + j];
        next = j;
      }
    }
    if (next === -1) {
      // Pick unvisited with highest frequency
      for (let j = 0; j < numColours; j++) {
        if (!visited[j] && (next === -1 || colours[j].count > colours[next].count)) {
          next = j;
        }
      }
    }
    visited[next] = 1;
    order.push(next);
    curr = next;
  }

  return order.map((i) => colours[i]);
}

/**
 * Order palette entries: transparent ones first (sorted by alpha), then according to strategy.
 */
export function orderPalette(
  rgba: Uint8Array,
  colours: ColourEntry[],
  strategy: PaletteStrategy,
  width: number,
  height: number
): ColourEntry[] {
  let baseOrder: ColourEntry[];

  if (strategy === 'adjacency') {
    baseOrder = adjacencyOrder(rgba, colours, width, height);
  } else if (strategy === 'luminance') {
    const lum = (c: ColourEntry) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
    baseOrder = [...colours].sort((a, b) => lum(a) - lum(b) || a.word - b.word);
  } else if (strategy === 'occurrence') {
    baseOrder = [...colours].sort((a, b) => a.firstIdx - b.firstIdx);
  } else {
    // 'count'
    baseOrder = [...colours].sort((a, b) => b.count - a.count || a.word - b.word);
  }

  // PNG spec: tRNS chunk for palette defines alpha for entries 0 .. len-1.
  // Entries after tRNS are assumed 255. Therefore, non-opaque entries MUST be placed first!
  return baseOrder.sort((x, y) => {
    const xa = x.rgba[3] === 255 ? 1 : 0;
    const ya = y.rgba[3] === 255 ? 1 : 0;
    if (xa !== ya) return xa - ya;
    if (xa === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    return 0; // preserve relative order from baseOrder
  });
}

export interface PaletteForm {
  plte: Uint8Array;
  trns: Uint8Array | null;
  indices: Uint8Array;
}

/**
 * Build PLTE, tRNS, and index map for a given palette ordering.
 */
export function buildPaletteForm(
  rgba: Uint8Array,
  colours: ColourEntry[],
  strategy: PaletteStrategy,
  width: number,
  height: number
): PaletteForm {
  const entries = orderPalette(rgba, colours, strategy, width, height);
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.word, i));

  const plte = new Uint8Array(entries.length * 3);
  let lastNonOpaque = -1;

  for (let i = 0; i < entries.length; i++) {
    plte[i * 3] = entries[i].rgba[0];
    plte[i * 3 + 1] = entries[i].rgba[1];
    plte[i * 3 + 2] = entries[i].rgba[2];
    if (entries[i].rgba[3] !== 255) {
      lastNonOpaque = i;
    }
  }

  let trns: Uint8Array | null = null;
  if (lastNonOpaque >= 0) {
    trns = new Uint8Array(lastNonOpaque + 1);
    for (let i = 0; i <= lastNonOpaque; i++) {
      trns[i] = entries[i].rgba[3];
    }
  }

  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    indices[i] = index.get(u32[i])!;
  }

  return { plte, trns, indices };
}
