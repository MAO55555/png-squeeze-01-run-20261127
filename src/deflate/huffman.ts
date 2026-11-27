// Package-Merge algorithm for length-limited Huffman codes,
// canonical code generator, and dynamic/fixed block header encoder.
import { CL_ORDER, reverseBits, LENGTH_TO_CODE, LENGTH_TO_EXTRA, DIST_TO_CODE, DIST_TO_EXTRA } from './tables.ts';
import { BitWriter } from './bitstream.ts';

// Preallocated flat buffers for zero-allocation Package-Merge
const PM_WEIGHT = new Float64Array(8192);
const PM_LEFT = new Int32Array(8192);
const PM_RIGHT = new Int32Array(8192);
const PM_LIST0 = new Int32Array(4096);
const PM_LIST1 = new Int32Array(4096);
const PM_ACT_SYM = new Uint16Array(512);
const PM_ACT_WT = new Float64Array(512);
const PM_LEAF_ORD = new Int32Array(512);

// Precomputed Fixed Huffman codes (RFC 1951, Section 3.2.6)
export const FIXED_LIT_LENS = new Uint8Array(288);
export const FIXED_LIT_CODES = new Uint16Array(288);
export const FIXED_DIST_LENS = new Uint8Array(32).fill(5);
export const FIXED_DIST_CODES = new Uint16Array(32);

(() => {
  for (let i = 0; i <= 143; i++) {
    FIXED_LIT_LENS[i] = 8;
    FIXED_LIT_CODES[i] = reverseBits(48 + i, 8);
  }
  for (let i = 144; i <= 255; i++) {
    FIXED_LIT_LENS[i] = 9;
    FIXED_LIT_CODES[i] = reverseBits(400 + (i - 144), 9);
  }
  for (let i = 256; i <= 279; i++) {
    FIXED_LIT_LENS[i] = 7;
    FIXED_LIT_CODES[i] = reverseBits(i - 256, 7);
  }
  for (let i = 280; i <= 287; i++) {
    FIXED_LIT_LENS[i] = 8;
    FIXED_LIT_CODES[i] = reverseBits(192 + (i - 280), 8);
  }
  for (let i = 0; i < 32; i++) {
    FIXED_DIST_CODES[i] = reverseBits(i, 5);
  }
})();

/**
 * Zero-allocation Package-Merge algorithm for optimal length-limited prefix codes (Larmore & Hirschberg 1990).
 */
export function buildLengthLimitedTree(frequencies: Uint32Array | number[], maxBits: number): Uint8Array {
  const numSymbols = frequencies.length;
  const bitLengths = new Uint8Array(numSymbols);

  let n = 0;
  for (let i = 0; i < numSymbols; i++) {
    const f = frequencies[i];
    if (f > 0) {
      PM_ACT_SYM[n] = i;
      PM_ACT_WT[n] = f;
      PM_LEAF_ORD[n] = n;
      n++;
    }
  }

  if (n === 0) return bitLengths;
  if (n === 1) {
    bitLengths[PM_ACT_SYM[0]] = 1;
    return bitLengths;
  }

  // Sort leaves by weight
  const leafOrder = Array.from(PM_LEAF_ORD.subarray(0, n));
  leafOrder.sort((a, b) => PM_ACT_WT[a] - PM_ACT_WT[b] || PM_ACT_SYM[a] - PM_ACT_SYM[b]);

  let nextNode = n;
  for (let i = 0; i < n; i++) {
    const leafIdx = leafOrder[i];
    PM_WEIGHT[i] = PM_ACT_WT[leafIdx];
    PM_LEFT[i] = -1 - leafIdx; // encodes leaf
    PM_RIGHT[i] = -1;
  }

  let currList = PM_LIST0;
  let nextList = PM_LIST1;
  let currLen = n;
  for (let i = 0; i < n; i++) currList[i] = i;

  for (let stage = 1; stage < maxBits; stage++) {
    const numPairs = currLen >>> 1;
    let nextLen = 0;

    const pkgStart = nextNode;
    for (let p = 0; p < numPairs; p++) {
      const idxA = currList[2 * p];
      const idxB = currList[2 * p + 1];
      const w = PM_WEIGHT[idxA] + PM_WEIGHT[idxB];
      const nodeIdx = nextNode++;
      PM_WEIGHT[nodeIdx] = w;
      PM_LEFT[nodeIdx] = idxA;
      PM_RIGHT[nodeIdx] = idxB;
    }
    const pkgEnd = nextNode;

    let pIdx = pkgStart;
    let lIdx = 0;
    while (pIdx < pkgEnd && lIdx < n) {
      if (PM_WEIGHT[pIdx] <= PM_WEIGHT[lIdx]) {
        nextList[nextLen++] = pIdx++;
      } else {
        nextList[nextLen++] = lIdx++;
      }
    }
    while (pIdx < pkgEnd) nextList[nextLen++] = pIdx++;
    while (lIdx < n) nextList[nextLen++] = lIdx++;

    const tmp = currList;
    currList = nextList;
    nextList = tmp;
    currLen = nextLen;
  }

  const numSelect = Math.min(2 * n - 2, currLen);

  function countLeaves(nodeIdx: number): void {
    const left = PM_LEFT[nodeIdx];
    if (left < 0) {
      const leafIdx = -1 - left;
      bitLengths[PM_ACT_SYM[leafIdx]]++;
      return;
    }
    countLeaves(left);
    countLeaves(PM_RIGHT[nodeIdx]);
  }

  for (let i = 0; i < numSelect; i++) {
    countLeaves(currList[i]);
  }

  return bitLengths;
}

export interface HuffmanCodes {
  lengths: Uint8Array;
  codes: Uint16Array;
  reversedCodes: Uint16Array;
}

export function buildCanonicalCodes(lengths: Uint8Array): HuffmanCodes {
  let maxBits = 0;
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > maxBits) maxBits = lengths[i];
  }

  const bl_count = new Uint16Array(maxBits + 1);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) bl_count[lengths[i]]++;
  }

  let code = 0;
  bl_count[0] = 0;
  const next_code = new Uint16Array(maxBits + 1);
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + bl_count[bits - 1]) << 1;
    next_code[bits] = code;
  }

  const codes = new Uint16Array(lengths.length);
  const reversedCodes = new Uint16Array(lengths.length);

  for (let n = 0; n < lengths.length; n++) {
    const len = lengths[n];
    if (len !== 0) {
      const c = next_code[len]++;
      codes[n] = c;
      reversedCodes[n] = reverseBits(c, len);
    }
  }

  return { lengths, codes, reversedCodes };
}

export interface RleToken {
  code: number;
  extraBits: number;
  extraValue: number;
}

export function encodeTreeLengths(combined: Uint8Array): RleToken[] {
  const tokens: RleToken[] = [];
  const len = combined.length;
  let i = 0;

  while (i < len) {
    const val = combined[i];
    let run = 1;
    while (i + run < len && combined[i + run] === val) {
      run++;
    }

    if (val === 0) {
      while (run >= 11) {
        const count = Math.min(run, 138);
        tokens.push({ code: 18, extraBits: 7, extraValue: count - 11 });
        i += count;
        run -= count;
      }
      if (run >= 3) {
        tokens.push({ code: 17, extraBits: 3, extraValue: run - 3 });
        i += run;
        run = 0;
      } else {
        while (run > 0) {
          tokens.push({ code: 0, extraBits: 0, extraValue: 0 });
          i++;
          run--;
        }
      }
    } else {
      tokens.push({ code: val, extraBits: 0, extraValue: 0 });
      i++;
      run--;

      while (run >= 3) {
        const count = Math.min(run, 6);
        tokens.push({ code: 16, extraBits: 2, extraValue: count - 3 });
        i += count;
        run -= count;
      }
      while (run > 0) {
        tokens.push({ code: val, extraBits: 0, extraValue: 0 });
        i++;
        run--;
      }
    }
  }

  return tokens;
}

export interface PreparedDynamicHeader {
  hlit: number;
  hdist: number;
  hclen: number;
  clTree: HuffmanCodes;
  rleTokens: RleToken[];
  totalHeaderBits: number;
}

export function prepareDynamicHeader(
  litTree: HuffmanCodes,
  distTree: HuffmanCodes
): PreparedDynamicHeader {
  let hlit = 286;
  while (hlit > 257 && litTree.lengths[hlit - 1] === 0) {
    hlit--;
  }

  let hdist = 30;
  while (hdist > 1 && distTree.lengths[hdist - 1] === 0) {
    hdist--;
  }

  const combined = new Uint8Array(hlit + hdist);
  combined.set(litTree.lengths.subarray(0, hlit), 0);
  combined.set(distTree.lengths.subarray(0, hdist), hlit);

  const rleTokens = encodeTreeLengths(combined);

  const clFreqs = new Uint32Array(19);
  for (const tok of rleTokens) {
    clFreqs[tok.code]++;
  }

  const clLengths = buildLengthLimitedTree(clFreqs, 7);
  const clTree = buildCanonicalCodes(clLengths);

  let hclen = 19;
  while (hclen > 4 && clTree.lengths[CL_ORDER[hclen - 1]] === 0) {
    hclen--;
  }

  // 3 bits block header + 5 + 5 + 4 bits (HLIT, HDIST, HCLEN) + hclen * 3
  let totalBits = 3 + 5 + 5 + 4 + hclen * 3;
  for (const tok of rleTokens) {
    totalBits += clTree.lengths[tok.code] + tok.extraBits;
  }

  return { hlit, hdist, hclen, clTree, rleTokens, totalHeaderBits: totalBits };
}

export function writeDynamicHeader(
  writer: BitWriter,
  header: PreparedDynamicHeader,
  isFinal: boolean
): void {
  // BFINAL (1 bit) + BTYPE 10 (2 bits)
  writer.writeBits((isFinal ? 1 : 0) | (2 << 1), 3);

  writer.writeBits(header.hlit - 257, 5);
  writer.writeBits(header.hdist - 1, 5);
  writer.writeBits(header.hclen - 4, 4);

  for (let i = 0; i < header.hclen; i++) {
    writer.writeBits(header.clTree.lengths[CL_ORDER[i]], 3);
  }

  for (const tok of header.rleTokens) {
    writer.writeBits(header.clTree.reversedCodes[tok.code], header.clTree.lengths[tok.code]);
    if (tok.extraBits > 0) {
      writer.writeBits(tok.extraValue, tok.extraBits);
    }
  }
}

export function writeFixedHeader(writer: BitWriter, isFinal: boolean): void {
  // BFINAL (1 bit) + BTYPE 01 (2 bits)
  writer.writeBits((isFinal ? 1 : 0) | (1 << 1), 3);
}
