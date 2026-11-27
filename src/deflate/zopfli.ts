// Zopfli-style optimal parsing Deflate engine with Pareto match cache,
// statistical feedback iterations, and block splitting.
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
  prepareDynamicHeader,
  writeDynamicHeader,
  writeFixedHeader,
  FIXED_LIT_LENS,
  FIXED_LIT_CODES,
  FIXED_DIST_LENS,
  FIXED_DIST_CODES,
} from './huffman.ts';
import { computeSame, findBlockMatches } from './lz77.ts';
import type { BlockMatches } from './lz77.ts';
import { adler32 } from '../png.ts';

export interface Token {
  isMatch: boolean;
  lit: number;
  len: number;
  dist: number;
}

export interface ZopfliOptions {
  numIterations?: number;
  maxChain?: number;
  splitBlocks?: boolean;
}

function greedySeedTokens(
  data: Uint8Array,
  blockStart: number,
  blockEnd: number,
  matches: BlockMatches
): Token[] {
  const tokens: Token[] = [];
  let pos = blockStart;
  const { matchCount, matchLens, matchDists } = matches;

  while (pos < blockEnd) {
    const relPos = pos - blockStart;
    const count = matchCount[relPos];
    if (count > 0) {
      const bestIdx = (relPos << 3) + count - 1;
      const ml = matchLens[bestIdx];
      const dist = matchDists[bestIdx];
      tokens.push({ isMatch: true, lit: 0, len: ml, dist });
      pos += ml;
    } else {
      tokens.push({ isMatch: false, lit: data[pos], len: 1, dist: 0 });
      pos++;
    }
  }

  return tokens;
}

function optimalParseBlock(
  data: Uint8Array,
  blockStart: number,
  blockEnd: number,
  matches: BlockMatches,
  litCosts: Float32Array,
  distCosts: Float32Array
): Token[] {
  const blockSize = blockEnd - blockStart;
  const dpCost = new Float32Array(blockSize + 1).fill(Infinity);
  const dpFrom = new Int32Array(blockSize + 1).fill(-1);
  const dpDist = new Uint16Array(blockSize + 1);

  dpCost[0] = 0;
  const { matchCount, matchLens, matchDists } = matches;

  for (let relPos = 0; relPos < blockSize; relPos++) {
    const c = dpCost[relPos];
    if (c === Infinity) continue;

    const absPos = blockStart + relPos;

    // 1. Literal transition
    const lit = data[absPos];
    const nextLitCost = c + litCosts[lit];
    if (nextLitCost < dpCost[relPos + 1]) {
      dpCost[relPos + 1] = nextLitCost;
      dpFrom[relPos + 1] = relPos;
      dpDist[relPos + 1] = 0;
    }

    // 2. Match transitions
    const count = matchCount[relPos];
    if (count > 0) {
      const base = relPos << 3;
      let prevL = 2;
      for (let m = 0; m < count; m++) {
        const ml = matchLens[base + m];
        const md = matchDists[base + m];
        const dCode = DIST_TO_CODE[md];
        const dCost = distCosts[dCode] + DIST_TO_EXTRA[md];

        // Evaluate direct small sublengths up to 16
        const maxDirect = Math.min(16, ml);
        for (let sl = Math.max(3, prevL + 1); sl <= maxDirect; sl++) {
          const slCode = LENGTH_TO_CODE[sl];
          const sCost = c + litCosts[slCode] + LENGTH_TO_EXTRA[sl] + dCost;
          if (sCost < dpCost[relPos + sl]) {
            dpCost[relPos + sl] = sCost;
            dpFrom[relPos + sl] = relPos;
            dpDist[relPos + sl] = md;
          }
        }

        // For large matches, evaluate ml and near-maximum boundaries
        if (ml > 16) {
          const minNear = Math.max(17, ml - 2);
          for (let sl = minNear; sl <= ml; sl++) {
            const slCode = LENGTH_TO_CODE[sl];
            const sCost = c + litCosts[slCode] + LENGTH_TO_EXTRA[sl] + dCost;
            if (sCost < dpCost[relPos + sl]) {
              dpCost[relPos + sl] = sCost;
              dpFrom[relPos + sl] = relPos;
              dpDist[relPos + sl] = md;
            }
          }
        }

        prevL = ml;
      }
    }
  }

  // Backtrack
  const tokens: Token[] = [];
  let curr = blockSize;
  while (curr > 0) {
    const prev = dpFrom[curr];
    const dist = dpDist[curr];
    if (dist === 0) {
      tokens.push({ isMatch: false, lit: data[blockStart + curr - 1], len: 1, dist: 0 });
    } else {
      tokens.push({ isMatch: true, lit: 0, len: curr - prev, dist });
    }
    curr = prev;
  }

  tokens.reverse();
  return tokens;
}

interface EncodedBlockPlan {
  isDynamic: boolean;
  tokens: Token[];
  litTree?: any;
  distTree?: any;
  dynamicHeader?: any;
}

function planBlock(
  data: Uint8Array,
  blockStart: number,
  blockEnd: number,
  head: Int32Array,
  prev: Int32Array,
  same: Uint16Array,
  maxChain: number,
  numIterations: number
): EncodedBlockPlan {
  const matches = findBlockMatches(data, blockStart, blockEnd, head, prev, same, maxChain);

  const seedTokens = greedySeedTokens(data, blockStart, blockEnd, matches);
  const seedLitFreqs = new Uint32Array(286);
  const seedDistFreqs = new Uint32Array(30);
  seedLitFreqs[256] = 1;
  for (const tok of seedTokens) {
    if (!tok.isMatch) seedLitFreqs[tok.lit]++;
    else {
      seedLitFreqs[LENGTH_TO_CODE[tok.len]]++;
      seedDistFreqs[DIST_TO_CODE[tok.dist]]++;
    }
  }

  const litCosts = new Float32Array(286);
  const distCosts = new Float32Array(30);
  const initialLitLens = buildLengthLimitedTree(seedLitFreqs, 15);
  const initialDistLens = buildLengthLimitedTree(seedDistFreqs, 15);

  for (let i = 0; i < 286; i++) litCosts[i] = initialLitLens[i] > 0 ? initialLitLens[i] : 15;
  for (let i = 0; i < 30; i++) distCosts[i] = initialDistLens[i] > 0 ? initialDistLens[i] : 15;

  let tokens: Token[] = [];
  let litLengths = new Uint8Array(286);
  let distLengths = new Uint8Array(30);

  for (let it = 0; it < numIterations; it++) {
    tokens = optimalParseBlock(data, blockStart, blockEnd, matches, litCosts, distCosts);

    const litFreqs = new Uint32Array(286);
    const distFreqs = new Uint32Array(30);
    litFreqs[256] = 1;

    for (let t = 0; t < tokens.length; t++) {
      const tok = tokens[t];
      if (!tok.isMatch) litFreqs[tok.lit]++;
      else {
        litFreqs[LENGTH_TO_CODE[tok.len]]++;
        distFreqs[DIST_TO_CODE[tok.dist]]++;
      }
    }

    litLengths = buildLengthLimitedTree(litFreqs, 15);
    distLengths = buildLengthLimitedTree(distFreqs, 15);

    for (let i = 0; i < 286; i++) litCosts[i] = litLengths[i] > 0 ? litLengths[i] : 15;
    for (let i = 0; i < 30; i++) distCosts[i] = distLengths[i] > 0 ? distLengths[i] : 15;
  }

  const litTree = buildCanonicalCodes(litLengths);
  const distTree = buildCanonicalCodes(distLengths);
  const dynHeader = prepareDynamicHeader(litTree, distTree);

  let dynBits = dynHeader.totalHeaderBits + litTree.lengths[256];
  let fixBits = 3 + FIXED_LIT_LENS[256];

  for (const tok of tokens) {
    if (!tok.isMatch) {
      dynBits += litTree.lengths[tok.lit];
      fixBits += FIXED_LIT_LENS[tok.lit];
    } else {
      const l = tok.len;
      const lCode = LENGTH_TO_CODE[l];
      const lExtra = LENGTH_TO_EXTRA[l];

      const d = tok.dist;
      const dCode = DIST_TO_CODE[d];
      const dExtra = DIST_TO_EXTRA[d];

      dynBits += litTree.lengths[lCode] + lExtra + distTree.lengths[dCode] + dExtra;
      fixBits += FIXED_LIT_LENS[lCode] + lExtra + FIXED_DIST_LENS[dCode] + dExtra;
    }
  }

  if (fixBits < dynBits) {
    return { isDynamic: false, tokens };
  } else {
    return {
      isDynamic: true,
      tokens,
      litTree,
      distTree,
      dynamicHeader: dynHeader,
    };
  }
}

function emitBlock(writer: BitWriter, plan: EncodedBlockPlan, isFinal: boolean): void {
  if (plan.isDynamic) {
    writeDynamicHeader(writer, plan.dynamicHeader, isFinal);
    const litTree = plan.litTree;
    const distTree = plan.distTree;

    for (const tok of plan.tokens) {
      if (!tok.isMatch) {
        writer.writeBits(litTree.reversedCodes[tok.lit], litTree.lengths[tok.lit]);
      } else {
        const l = tok.len;
        const lCode = LENGTH_TO_CODE[l];
        writer.writeBits(litTree.reversedCodes[lCode], litTree.lengths[lCode]);
        if (LENGTH_TO_EXTRA[l] > 0) {
          writer.writeBits(l - LENGTH_TO_BASE[l], LENGTH_TO_EXTRA[l]);
        }

        const d = tok.dist;
        const dCode = DIST_TO_CODE[d];
        writer.writeBits(distTree.reversedCodes[dCode], distTree.lengths[dCode]);
        if (DIST_TO_EXTRA[d] > 0) {
          writer.writeBits(d - DIST_TO_BASE[d], DIST_TO_EXTRA[d]);
        }
      }
    }
    writer.writeBits(litTree.reversedCodes[256], litTree.lengths[256]);
  } else {
    writeFixedHeader(writer, isFinal);
    for (const tok of plan.tokens) {
      if (!tok.isMatch) {
        writer.writeBits(FIXED_LIT_CODES[tok.lit], FIXED_LIT_LENS[tok.lit]);
      } else {
        const l = tok.len;
        const lCode = LENGTH_TO_CODE[l];
        writer.writeBits(FIXED_LIT_CODES[lCode], FIXED_LIT_LENS[lCode]);
        if (LENGTH_TO_EXTRA[l] > 0) {
          writer.writeBits(l - LENGTH_TO_BASE[l], LENGTH_TO_EXTRA[l]);
        }

        const d = tok.dist;
        const dCode = DIST_TO_CODE[d];
        writer.writeBits(FIXED_DIST_CODES[dCode], FIXED_DIST_LENS[dCode]);
        if (DIST_TO_EXTRA[d] > 0) {
          writer.writeBits(d - DIST_TO_BASE[d], DIST_TO_EXTRA[d]);
        }
      }
    }
    writer.writeBits(FIXED_LIT_CODES[256], FIXED_LIT_LENS[256]);
  }
}

export function deflateZopfli(data: Uint8Array, options: ZopfliOptions = {}): Uint8Array {
  const numIterations = options.numIterations ?? 2;
  const maxChain = options.maxChain ?? 128;
  const splitBlocks = options.splitBlocks ?? false;

  const len = data.length;
  if (len === 0) {
    const out = new Uint8Array(6);
    out[0] = 0x78; out[1] = 0x01; out[2] = 0x01; out[3] = 0x00; out[4] = 0x00; out[5] = 0x00;
    return out;
  }

  const same = computeSame(data);

  const blockRanges: [number, number][] = [];
  if (splitBlocks && len >= 131072) {
    const mid = (len >>> 1) & ~0x7ff;
    blockRanges.push([0, mid]);
    blockRanges.push([mid, len]);
  } else {
    blockRanges.push([0, len]);
  }

  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(32768).fill(-1);

  const plans: EncodedBlockPlan[] = [];
  for (let b = 0; b < blockRanges.length; b++) {
    const [bStart, bEnd] = blockRanges[b];
    plans.push(planBlock(data, bStart, bEnd, head, prev, same, maxChain, numIterations));
  }

  const writer = new BitWriter(Math.max(65536, len >>> 1));
  writer.buf[0] = 0x78;
  writer.buf[1] = 0xda;
  writer.pos = 2;

  for (let b = 0; b < plans.length; b++) {
    const isFinal = b === plans.length - 1;
    emitBlock(writer, plans[b], isFinal);
  }

  writer.flushByte();

  const checksum = adler32(data);
  const pos = writer.pos;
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
