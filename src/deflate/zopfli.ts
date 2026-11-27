// Zopfli-style optimal parsing Deflate engine.
import {
  LENGTH_TO_CODE,
  LENGTH_TO_EXTRA,
  LENGTH_TO_BASE,
  DIST_TO_CODE,
  DIST_TO_EXTRA,
  DIST_TO_BASE,
} from './tables.ts';
import { BitWriter } from './bitstream.ts';
import {
  buildLengthLimitedTree,
  buildCanonicalCodes,
  writeDynamicHeader,
} from './huffman.ts';
import { findMatches } from './lz77.ts';
import type { MatchCache } from './lz77.ts';
import { adler32 } from '../png.ts';

export interface Token {
  isMatch: boolean;
  lit: number;
  len: number;
  dist: number;
}

// Initial fixed Huffman costs
const FIXED_LIT_COSTS = new Float32Array(286);
const FIXED_DIST_COSTS = new Float32Array(30);

(() => {
  for (let i = 0; i <= 143; i++) FIXED_LIT_COSTS[i] = 8;
  for (let i = 144; i <= 255; i++) FIXED_LIT_COSTS[i] = 9;
  for (let i = 256; i <= 279; i++) FIXED_LIT_COSTS[i] = 7;
  for (let i = 280; i <= 285; i++) FIXED_LIT_COSTS[i] = 8;
  for (let i = 0; i < 30; i++) FIXED_DIST_COSTS[i] = 5;
})();

export interface ZopfliOptions {
  numIterations?: number;
  maxChain?: number;
}

/**
 * Perform shortest-path dynamic programming on LZ77 graph given symbol costs.
 */
function optimalParse(
  data: Uint8Array,
  matches: MatchCache,
  litCosts: Float32Array,
  distCosts: Float32Array
): Token[] {
  const len = data.length;
  const dpCost = new Float32Array(len + 1).fill(Infinity);
  const dpFrom = new Int32Array(len + 1).fill(-1);
  const dpDist = new Uint16Array(len + 1);

  dpCost[0] = 0;

  const { maxLen, maxDist, altLen, altDist } = matches;

  for (let i = 0; i < len; i++) {
    const c = dpCost[i];
    if (c === Infinity) continue;

    // 1. Literal transition
    const lit = data[i];
    const litCost = litCosts[lit];
    const nextLitCost = c + litCost;
    if (nextLitCost < dpCost[i + 1]) {
      dpCost[i + 1] = nextLitCost;
      dpFrom[i + 1] = i;
      dpDist[i + 1] = 0;
    }

    // 2. Longest match transition
    const ml = maxLen[i];
    const md = maxDist[i];
    if (ml >= 3) {
      const dCode = DIST_TO_CODE[md];
      const dExtra = DIST_TO_EXTRA[md];
      const dTotalCost = distCosts[dCode] + dExtra;

      const lCode = LENGTH_TO_CODE[ml];
      const mCost = litCosts[lCode] + dTotalCost + LENGTH_TO_EXTRA[ml];
      const nextMatchCost = c + mCost;
      if (nextMatchCost < dpCost[i + ml]) {
        dpCost[i + ml] = nextMatchCost;
        dpFrom[i + ml] = i;
        dpDist[i + ml] = md;
      }

      // Check sub-length ml - 1
      if (ml > 3) {
        const subL = ml - 1;
        const subLCode = LENGTH_TO_CODE[subL];
        const subCost = litCosts[subLCode] + dTotalCost + LENGTH_TO_EXTRA[subL];
        const nextSubCost = c + subCost;
        if (nextSubCost < dpCost[i + subL]) {
          dpCost[i + subL] = nextSubCost;
          dpFrom[i + subL] = i;
          dpDist[i + subL] = md;
        }
      }

      // Also evaluate small lengths 3..5 if ml > 5
      if (ml > 5) {
        for (let sl = 3; sl <= 5; sl++) {
          const slCode = LENGTH_TO_CODE[sl];
          const sCost = litCosts[slCode] + dTotalCost;
          const totalCost = c + sCost;
          if (totalCost < dpCost[i + sl]) {
            dpCost[i + sl] = totalCost;
            dpFrom[i + sl] = i;
            dpDist[i + sl] = md;
          }
        }
      }
    }

    // 3. Alternative match transition (closer distance)
    const al = altLen[i];
    const ad = altDist[i];
    if (al >= 3) {
      const alCode = LENGTH_TO_CODE[al];
      const adCode = DIST_TO_CODE[ad];
      const aCost = litCosts[alCode] + distCosts[adCode] + LENGTH_TO_EXTRA[al] + DIST_TO_EXTRA[ad];
      const nextAltCost = c + aCost;
      if (nextAltCost < dpCost[i + al]) {
        dpCost[i + al] = nextAltCost;
        dpFrom[i + al] = i;
        dpDist[i + al] = ad;
      }
    }
  }

  // Backtrack from end to collect tokens
  const tokens: Token[] = [];
  let curr = len;
  while (curr > 0) {
    const prev = dpFrom[curr];
    const dist = dpDist[curr];
    if (dist === 0) {
      tokens.push({ isMatch: false, lit: data[curr - 1], len: 1, dist: 0 });
    } else {
      tokens.push({ isMatch: true, lit: 0, len: curr - prev, dist });
    }
    curr = prev;
  }

  tokens.reverse();
  return tokens;
}

/**
 * Deflate input data using Zopfli-style optimal parsing.
 */
export function deflateZopfli(data: Uint8Array, options: ZopfliOptions = {}): Uint8Array {
  const numIterations = options.numIterations ?? 3;
  const maxChain = options.maxChain ?? 64;

  if (data.length === 0) {
    // Empty zlib stream
    const out = new Uint8Array(6);
    out[0] = 0x78;
    out[1] = 0x01;
    out[2] = 0x01;
    out[3] = 0x00;
    out[4] = 0x00;
    out[5] = 0x00;
    return out;
  }

  // 1. Precompute LZ77 matches
  const matches = findMatches(data, maxChain);

  // 2. Initialize symbol costs
  const litCosts = new Float32Array(286);
  const distCosts = new Float32Array(30);
  litCosts.set(FIXED_LIT_COSTS);
  distCosts.set(FIXED_DIST_COSTS);

  let tokens: Token[] = [];
  let litLengths = new Uint8Array(286);
  let distLengths = new Uint8Array(30);

  // 3. Iterative cost modeling loop
  for (let it = 0; it < numIterations; it++) {
    tokens = optimalParse(data, matches, litCosts, distCosts);

    // Tally symbol frequencies
    const litFreqs = new Uint32Array(286);
    const distFreqs = new Uint32Array(30);
    litFreqs[256] = 1; // End of block

    for (let t = 0; t < tokens.length; t++) {
      const tok = tokens[t];
      if (!tok.isMatch) {
        litFreqs[tok.lit]++;
      } else {
        litFreqs[LENGTH_TO_CODE[tok.len]]++;
        distFreqs[DIST_TO_CODE[tok.dist]]++;
      }
    }

    // Build optimal length-limited prefix codes
    litLengths = buildLengthLimitedTree(litFreqs, 15);
    distLengths = buildLengthLimitedTree(distFreqs, 15);

    // Update symbol costs for next iteration
    for (let i = 0; i < 286; i++) {
      litCosts[i] = litLengths[i] > 0 ? litLengths[i] : 15;
    }
    for (let i = 0; i < 30; i++) {
      distCosts[i] = distLengths[i] > 0 ? distLengths[i] : 15;
    }
  }

  // 4. Canonical Huffman trees
  const litTree = buildCanonicalCodes(litLengths);
  const distTree = buildCanonicalCodes(distLengths);

  // 5. Emit complete zlib stream
  const writer = new BitWriter(Math.max(65536, data.length >>> 1));

  // Zlib header (0x78 0xDA: deflate, 32K window, max compression)
  writer.buf[0] = 0x78;
  writer.buf[1] = 0xda;
  writer.pos = 2;

  // Emit dynamic block header with BFINAL = 1
  writeDynamicHeader(writer, litTree, distTree, true);

  // Emit tokens
  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t];
    if (!tok.isMatch) {
      writer.writeBits(litTree.reversedCodes[tok.lit], litTree.lengths[tok.lit]);
    } else {
      const l = tok.len;
      const lCode = LENGTH_TO_CODE[l];
      writer.writeBits(litTree.reversedCodes[lCode], litTree.lengths[lCode]);
      const lExtra = LENGTH_TO_EXTRA[l];
      if (lExtra > 0) {
        writer.writeBits(l - LENGTH_TO_BASE[l], lExtra);
      }

      const d = tok.dist;
      const dCode = DIST_TO_CODE[d];
      writer.writeBits(distTree.reversedCodes[dCode], distTree.lengths[dCode]);
      const dExtra = DIST_TO_EXTRA[d];
      if (dExtra > 0) {
        writer.writeBits(d - DIST_TO_BASE[d], dExtra);
      }
    }
  }

  // End of block symbol (code 256)
  writer.writeBits(litTree.reversedCodes[256], litTree.lengths[256]);

  // Align to byte boundary
  writer.flushByte();

  // Adler-32 trailer (4 bytes, big-endian)
  const checksum = adler32(data);
  const pos = writer.pos;
  writer.writeBits(0, 0); // ensure capacity
  if (pos + 4 > writer.buf.length) {
    const newBuf = new Uint8Array(pos + 16);
    newBuf.set(writer.buf.subarray(0, pos), 0);
    writer.buf = newBuf;
  }
  const view = new DataView(writer.buf.buffer, writer.buf.byteOffset, writer.buf.byteLength);
  view.setUint32(pos, checksum);
  writer.pos += 4;

  return writer.finish();
}
