// PNG row filter algorithms, heuristics, and adaptive selection.
import { filterRow } from './png.ts';
import { deflateSync } from 'node:zlib';

export type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

/**
 * Minimum-sum-of-absolute-differences heuristic (PNG Spec 12.8).
 */
export function signedSum(row: Uint8Array): number {
  let s = 0;
  const len = row.length;
  for (let i = 0; i < len; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/**
 * Fewest-distinct-pairs heuristic.
 */
export function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let count = 0;
  const len = row.length;
  for (let i = 1; i < len; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      count++;
    }
  }
  return count;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 7;

/**
 * Filter whole image raster into PNG raw scanlines (each row preceded by filter byte).
 */
export function filterRaster(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: FilterChoice,
  out?: Uint8Array
): Uint8Array {
  const stride = width * bpp;
  const expectedSize = height * (stride + 1);
  const raw = out && out.length === expectedSize ? out : new Uint8Array(expectedSize);

  if (typeof choice === 'number') {
    // Fixed filter across all rows
    for (let y = 0; y < height; y++) {
      const cur = samples.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
      const at = y * (stride + 1);
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
    }
    return raw;
  }

  // Adaptive per-row choices
  const trials = Array.from({ length: 5 }, (_, t) => {
    const r = new Uint8Array(stride + 1);
    r[0] = t;
    return r;
  });

  const seen = new Uint32Array(65536);
  let stamp = 0;

  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);

    let bestType = 0;
    let bestCost = Infinity;

    if (choice === 'minsum') {
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trials[t].subarray(1));
        const cost = signedSum(trials[t].subarray(1));
        if (cost < bestCost) {
          bestCost = cost;
          bestType = t;
        }
      }
      raw.set(trials[bestType], at);
    } else if (choice === 'pairs') {
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trials[t].subarray(1));
        const cost = pairsOf(trials[t].subarray(1), seen, ++stamp);
        if (cost < bestCost) {
          bestCost = cost;
          bestType = t;
        }
      }
      raw.set(trials[bestType], at);
    } else if (choice === 'brute') {
      const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trials[t].subarray(1));
        const zlibOpts = before.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before };
        const cost = deflateSync(trials[t], zlibOpts).length;
        if (cost < bestCost) {
          bestCost = cost;
          bestType = t;
        }
      }
      raw.set(trials[bestType], at);
    }
  }

  return raw;
}
