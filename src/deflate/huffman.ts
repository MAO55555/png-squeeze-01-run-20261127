// Package-Merge algorithm for length-limited Huffman codes,
// canonical code generator, and dynamic block header encoder.
import { CL_ORDER, reverseBits } from './tables.ts';
import { BitWriter } from './bitstream.ts';

interface LeafItem {
  weight: number;
  symbol: number;
}

interface PackageItem {
  weight: number;
  leaves: Uint16Array;
}

type Item = LeafItem | PackageItem;

/**
 * Exact Package-Merge algorithm for optimal length-limited prefix codes (Larmore & Hirschberg 1990).
 */
export function buildLengthLimitedTree(frequencies: Uint32Array | number[], maxBits: number): Uint8Array {
  const numSymbols = frequencies.length;
  const bitLengths = new Uint8Array(numSymbols);

  // Collect active symbols
  const active: LeafItem[] = [];
  for (let i = 0; i < numSymbols; i++) {
    const f = frequencies[i];
    if (f > 0) {
      active.push({ weight: f, symbol: i });
    }
  }

  const n = active.length;
  if (n === 0) return bitLengths;
  if (n === 1) {
    bitLengths[active[0].symbol] = 1;
    return bitLengths;
  }

  // Sort base leaves by weight ascending
  active.sort((a, b) => a.weight - b.weight || a.symbol - b.symbol);

  // If active symbols exceed 2^maxBits, we cap
  const maxPossible = 1 << maxBits;
  if (n > maxPossible) {
    throw new Error(`Cannot construct tree of depth ${maxBits} with ${n} symbols`);
  }

  // Run Package-Merge stages: 0 to maxBits - 1
  let currentList: Item[] = active;

  for (let stage = 1; stage < maxBits; stage++) {
    // Pair adjacent items from currentList
    const numPairs = currentList.length >>> 1;
    const packaged: PackageItem[] = new Array(numPairs);

    for (let p = 0; p < numPairs; p++) {
      const itA = currentList[2 * p];
      const itB = currentList[2 * p + 1];
      const w = itA.weight + itB.weight;

      const leavesA = 'leaves' in itA ? itA.leaves : Uint16Array.of(itA.symbol);
      const leavesB = 'leaves' in itB ? itB.leaves : Uint16Array.of(itB.symbol);

      const combined = new Uint16Array(leavesA.length + leavesB.length);
      combined.set(leavesA, 0);
      combined.set(leavesB, leavesA.length);

      packaged[p] = { weight: w, leaves: combined };
    }

    // Merge-sort packaged with original active leaves
    const merged: Item[] = new Array(packaged.length + active.length);
    let pIdx = 0;
    let aIdx = 0;
    let mIdx = 0;

    while (pIdx < packaged.length && aIdx < active.length) {
      if (packaged[pIdx].weight <= active[aIdx].weight) {
        merged[mIdx++] = packaged[pIdx++];
      } else {
        merged[mIdx++] = active[aIdx++];
      }
    }
    while (pIdx < packaged.length) merged[mIdx++] = packaged[pIdx++];
    while (aIdx < active.length) merged[mIdx++] = active[aIdx++];

    currentList = merged;
  }

  // At the final stage, select the 2N - 2 items with minimum weight
  const numSelect = 2 * n - 2;
  const selectCount = Math.min(numSelect, currentList.length);

  for (let i = 0; i < selectCount; i++) {
    const item = currentList[i];
    if ('leaves' in item) {
      const lvs = item.leaves;
      for (let j = 0; j < lvs.length; j++) {
        bitLengths[lvs[j]]++;
      }
    } else {
      bitLengths[item.symbol]++;
    }
  }

  return bitLengths;
}

export interface HuffmanCodes {
  lengths: Uint8Array;
  codes: Uint16Array;
  reversedCodes: Uint16Array;
}

/**
 * Generate canonical Huffman codes and pre-reversed codes for bitwriter.
 */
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

/**
 * Encode combined code lengths of literal and distance trees using codes 0..18.
 */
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
      // First instance must be output as literal length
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

/**
 * Write dynamic Huffman block header to BitWriter.
 */
export function writeDynamicHeader(
  writer: BitWriter,
  litTree: HuffmanCodes,
  distTree: HuffmanCodes,
  isFinal: boolean
): void {
  // BFINAL (1 bit) + BTYPE 10 (2 bits)
  writer.writeBits((isFinal ? 1 : 0) | (2 << 1), 3);

  // Find effective HLIT (at least 257)
  let hlit = 286;
  while (hlit > 257 && litTree.lengths[hlit - 1] === 0) {
    hlit--;
  }

  // Find effective HDIST (at least 1)
  let hdist = 30;
  while (hdist > 1 && distTree.lengths[hdist - 1] === 0) {
    hdist--;
  }

  const combined = new Uint8Array(hlit + hdist);
  combined.set(litTree.lengths.subarray(0, hlit), 0);
  combined.set(distTree.lengths.subarray(0, hdist), hlit);

  const rleTokens = encodeTreeLengths(combined);

  // Tally CL code frequencies
  const clFreqs = new Uint32Array(19);
  for (const tok of rleTokens) {
    clFreqs[tok.code]++;
  }

  // Build 7-bit length-limited tree for code lengths
  const clLengths = buildLengthLimitedTree(clFreqs, 7);
  const clTree = buildCanonicalCodes(clLengths);

  // Find HCLEN (number of code length codes - 4)
  let hclen = 19;
  while (hclen > 4 && clTree.lengths[CL_ORDER[hclen - 1]] === 0) {
    hclen--;
  }

  // Write HLIT, HDIST, HCLEN
  writer.writeBits(hlit - 257, 5);
  writer.writeBits(hdist - 1, 5);
  writer.writeBits(hclen - 4, 4);

  // Write code length code lengths
  for (let i = 0; i < hclen; i++) {
    writer.writeBits(clTree.lengths[CL_ORDER[i]], 3);
  }

  // Write encoded tree lengths
  for (const tok of rleTokens) {
    writer.writeBits(clTree.reversedCodes[tok.code], clTree.lengths[tok.code]);
    if (tok.extraBits > 0) {
      writer.writeBits(tok.extraValue, tok.extraBits);
    }
  }
}
