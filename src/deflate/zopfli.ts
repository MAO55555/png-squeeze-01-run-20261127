// Zopfli-style optimal parsing Deflate engine with Pareto match cache,
// statistical feedback iterations, and streaming block emission with bounded memory.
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
import { computeSame, findBlockMatches, CAP_SHIFT } from './lz77.ts';
import type { BlockMatches } from './lz77.ts';
import {
  initWasm,
  isWasmAvailable,
  getWasmBlockViews,
  getWasmTables,
  ensureWasmMemoryForBlock,
  runOptimalParseWasm,
} from './wasm.ts';
import type { WasmBlockViews } from './wasm.ts';
import { adler32 } from '../png.ts';

export interface ZopfliOptions {
  numIterations?: number;
  maxChain?: number;
  splitBlocks?: boolean;
  blockRanges?: [number, number][];
  rowBytes?: number;
  numRows?: number;
  stepBig?: number;
  splitThreshold?: number;
  maxBlockBytes?: number;
}

const WINDOW_SIZE = 32768;
const WINDOW_MASK = WINDOW_SIZE - 1;
const HASH_SIZE = 32768;
const HASH_MASK = HASH_SIZE - 1;
const MIN_MATCH = 3;
const MAX_MATCH = 258;

/**
 * Fast greedy LZ77 pass to estimate block entropy and find recursive split points.
 * Allocates ZERO match caches; memory is only 256 KB.
 */
export function findBlockRangesGreedy(
  data: Uint8Array,
  same: Uint16Array,
  rowBytes: number,
  numRows: number,
  len: number,
  chunkRows = 2,
  threshold = 120,
  maxDepth = 5,
  maxBlockBytes = 1000000
): [number, number][] {
  const numChunks = Math.ceil(numRows / chunkRows);
  const chunkLit = Array.from({ length: numChunks }, () => new Uint32Array(286));
  const chunkDist = Array.from({ length: numChunks }, () => new Uint32Array(30));

  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(WINDOW_SIZE).fill(-1);

  let pos = 0;
  while (pos < len) {
    const y = Math.min(numRows - 1, Math.floor(pos / rowBytes));
    const c = Math.min(numChunks - 1, Math.floor(y / chunkRows));

    if (pos > len - MIN_MATCH) {
      chunkLit[c][data[pos]]++;
      pos++;
      continue;
    }

    const h = ((data[pos] << 10) ^ (data[pos + 1] << 5) ^ data[pos + 2]) & HASH_MASK;
    let matchPos = head[h];
    prev[pos & WINDOW_MASK] = matchPos;
    head[h] = pos;

    const maxL = Math.min(MAX_MATCH, len - pos);
    let bestL = 0;
    let bestD = 0;
    const sameRun = same[pos];

    if (pos > 0 && data[pos - 1] === data[pos] && sameRun >= MIN_MATCH) {
      bestL = Math.min(maxL, sameRun);
      bestD = 1;
    }

    let chain = 0;
    while (matchPos !== -1 && chain < 32 && bestL < maxL) {
      const dist = pos - matchPos;
      if (dist > WINDOW_SIZE || dist <= 0) break;
      if (data[matchPos] === data[pos] && data[matchPos + bestL] === data[pos + bestL]) {
        let l = Math.min(sameRun, same[matchPos]);
        while (l < maxL && data[matchPos + l] === data[pos + l]) l++;
        if (l > bestL) {
          bestL = l;
          bestD = dist;
        }
      }
      matchPos = prev[matchPos & WINDOW_MASK];
      chain++;
    }

    if (bestL >= MIN_MATCH) {
      chunkLit[c][LENGTH_TO_CODE[bestL]]++;
      chunkDist[c][DIST_TO_CODE[bestD]]++;
      for (let f = 1; f < bestL && pos + f + 2 < len; f++) {
        const fp = pos + f;
        const fh = ((data[fp] << 10) ^ (data[fp + 1] << 5) ^ data[fp + 2]) & HASH_MASK;
        prev[fp & WINDOW_MASK] = head[fh];
        head[fh] = fp;
      }
      pos += bestL;
    } else {
      chunkLit[c][data[pos]]++;
      pos++;
    }
  }

  function estimateBits(c1: number, c2: number): number {
    let lCount = 0;
    let dCount = 0;
    const lit = new Uint32Array(286);
    const dist = new Uint32Array(30);
    for (let c = c1; c < c2; c++) {
      for (let i = 0; i < 286; i++) {
        lit[i] += chunkLit[c][i];
        lCount += chunkLit[c][i];
      }
      for (let i = 0; i < 30; i++) {
        dist[i] += chunkDist[c][i];
        dCount += chunkDist[c][i];
      }
    }
    let bits = 0;
    for (let i = 0; i < 286; i++) {
      if (lit[i] > 0) bits += lit[i] * Math.log2(lCount / lit[i]);
    }
    for (let i = 0; i < 30; i++) {
      if (dist[i] > 0) bits += dist[i] * Math.log2(dCount / dist[i]);
    }
    return bits + 300;
  }

  function findSplits(c1: number, c2: number, depth: number): number[] {
    if (depth <= 0 || c2 - c1 <= 2) return [c2];
    const baseCost = estimateBits(c1, c2);
    let bestC = -1;
    let minCost = baseCost;
    for (let c = c1 + 1; c < c2; c++) {
      const cost = estimateBits(c1, c) + estimateBits(c, c2);
      if (cost < minCost) {
        minCost = cost;
        bestC = c;
      }
    }
    if (bestC !== -1 && baseCost - minCost > threshold) {
      const left = findSplits(c1, bestC, depth - 1);
      const right = findSplits(bestC, c2, depth - 1);
      return [...left, ...right];
    }
    return [c2];
  }

  const splits = [0, ...findSplits(0, numChunks, maxDepth)];
  const rows = splits.map((c) => Math.min(numRows, c * chunkRows));
  const rawRanges: [number, number][] = [];
  for (let i = 0; i < rows.length - 1; i++) {
    rawRanges.push([rows[i] * rowBytes, rows[i + 1] * rowBytes]);
  }
  // maxBlockBytes is passed as argument
  const ranges: [number, number][] = [];
  for (const [s, e] of (rawRanges.length > 0 ? rawRanges : [[0, len]] as [number, number][])) {
    const sz = e - s;
    if (sz > maxBlockBytes) {
      const numSub = Math.ceil(sz / maxBlockBytes);
      const rowsPerSub = Math.ceil((sz / rowBytes) / numSub);
      let cur = s;
      for (let i = 0; i < numSub; i++) {
        const next = Math.min(e, cur + rowsPerSub * rowBytes);
        if (next > cur) ranges.push([cur, next]);
        cur = next;
      }
    } else {
      ranges.push([s, e]);
    }
  }
  return ranges.length > 0 ? ranges : [[0, len]];
}

function optimalParseBlock(
  data: Uint8Array,
  blockStart: number,
  blockEnd: number,
  matches: BlockMatches,
  litCosts: Float32Array,
  lenCost: Float32Array,
  dCostTable: Float32Array,
  tokenLens: Uint16Array,
  tokenDists: Uint16Array,
  dpCost: Float32Array,
  dpFrom: Int32Array,
  dpDist: Uint16Array
): number {
  const blockSize = blockEnd - blockStart;
  dpCost.fill(Infinity, 0, blockSize + 1);
  dpFrom.fill(-1, 0, blockSize + 1);
  dpDist.fill(0, 0, blockSize + 1);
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
      const base = relPos << CAP_SHIFT;
      let prevL = 2;
      for (let m = 0; m < count; m++) {
        let ml = matchLens[base + m];
        if (absPos + ml > blockEnd) ml = blockEnd - absPos;
        if (ml < 3) continue;

        const md = matchDists[base + m];
        const baseCost = c + dCostTable[md];

        // 1. Direct small lengths up to 16
        const maxDirect = Math.min(16, ml);
        for (let sl = Math.max(3, prevL + 1); sl <= maxDirect; sl++) {
          const sCost = baseCost + lenCost[sl];
          if (sCost < dpCost[relPos + sl]) {
            dpCost[relPos + sl] = sCost;
            dpFrom[relPos + sl] = relPos;
            dpDist[relPos + sl] = md;
          }
        }

        // 2. Above 16: steps of 4 and near-maximum boundaries
        if (ml > 16) {
          for (let sl = Math.max(17, prevL + 1); sl < ml - 2; sl += 4) {
            const sCost = baseCost + lenCost[sl];
            if (sCost < dpCost[relPos + sl]) {
              dpCost[relPos + sl] = sCost;
              dpFrom[relPos + sl] = relPos;
              dpDist[relPos + sl] = md;
            }
          }
          for (let sl = Math.max(17, ml - 2); sl <= ml; sl++) {
            const sCost = baseCost + lenCost[sl];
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

  // Backtrack into tokenLens and tokenDists (reverse order)
  let curr = blockSize;
  let count = 0;
  while (curr > 0) {
    const prev = dpFrom[curr];
    const dist = dpDist[curr];
    if (dist === 0) {
      tokenLens[count] = data[blockStart + curr - 1];
      tokenDists[count] = 0;
    } else {
      tokenLens[count] = curr - prev;
      tokenDists[count] = dist;
    }
    count++;
    curr = prev;
  }

  // Reverse tokens in place
  for (let i = 0, j = count - 1; i < j; i++, j--) {
    const tl = tokenLens[i]; tokenLens[i] = tokenLens[j]; tokenLens[j] = tl;
    const td = tokenDists[i]; tokenDists[i] = tokenDists[j]; tokenDists[j] = td;
  }

  return count;
}

interface EncodedBlockPlan {
  isDynamic: boolean;
  tokenCount: number;
  litTree?: any;
  distTree?: any;
  dynamicHeader?: any;
}

function planBlock(
  data: Uint8Array,
  blockStart: number,
  blockEnd: number,
  matches: BlockMatches,
  numIterations: number,
  tokenLens: Uint16Array,
  tokenDists: Uint16Array,
  dpCost: Float32Array,
  dpFrom: Int32Array,
  dpDist: Uint16Array,
  lenCost: Float32Array,
  dCostTable: Float32Array,
  wasmViews?: WasmBlockViews | null,
  stepBig = 4
): EncodedBlockPlan {
  const blockSize = blockEnd - blockStart;
  const useWasm = wasmViews !== null && wasmViews !== undefined && isWasmAvailable();
  if (useWasm) {
    wasmViews.data.set(data.subarray(blockStart, blockEnd));
    if (matches.matchCount !== wasmViews.matchCount) {
      wasmViews.matchCount.set(matches.matchCount);
      wasmViews.matchLens.set(matches.matchLens);
      wasmViews.matchDists.set(matches.matchDists);
    }
  }

  const seedLitFreqs = new Uint32Array(286);
  const seedDistFreqs = new Uint32Array(30);
  seedLitFreqs[256] = 1;
  let seedTotalLit = 1;
  let seedTotalDist = 0;

  let sPos = blockStart;
  const { matchCount, matchLens, matchDists } = matches;
  while (sPos < blockEnd) {
    const relPos = sPos - blockStart;
    const count = matchCount[relPos];
    if (count > 0) {
      const bestIdx = (relPos << CAP_SHIFT) + count - 1;
      let ml = matchLens[bestIdx];
      if (sPos + ml > blockEnd) ml = blockEnd - sPos;
      if (ml >= 3) {
        const md = matchDists[bestIdx];
        seedLitFreqs[LENGTH_TO_CODE[ml]]++;
        seedDistFreqs[DIST_TO_CODE[md]]++;
        seedTotalLit++;
        seedTotalDist++;
        sPos += ml;
        continue;
      }
    }
    seedLitFreqs[data[sPos]]++;
    seedTotalLit++;
    sPos++;
  }

  const litCosts = new Float32Array(286);
  const distCosts = new Float32Array(30);
  const logTotalLit0 = Math.log2(seedTotalLit);
  const logTotalDist0 = seedTotalDist > 0 ? Math.log2(seedTotalDist) : 0;
  for (let i = 0; i < 286; i++) {
    litCosts[i] = seedLitFreqs[i] > 0 ? logTotalLit0 - Math.log2(seedLitFreqs[i]) : 15;
  }
  for (let i = 0; i < 30; i++) {
    distCosts[i] = seedDistFreqs[i] > 0 ? logTotalDist0 - Math.log2(seedDistFreqs[i]) : 15;
  }

  let tokenCount = 0;
  const litFreqs = new Uint32Array(286);
  const distFreqs = new Uint32Array(30);

  for (let it = 0; it < numIterations; it++) {
    for (let l = 3; l <= 258; l++) {
      lenCost[l] = litCosts[LENGTH_TO_CODE[l]] + LENGTH_TO_EXTRA[l];
    }
    for (let d = 1; d <= 32768; d++) {
      dCostTable[d] = distCosts[DIST_TO_CODE[d]] + DIST_TO_EXTRA[d];
    }

    if (useWasm) {
      const wasmTables = getWasmTables();
      wasmTables.litCosts.set(litCosts);
      wasmTables.lenCost.set(lenCost);
      wasmTables.dCostTable.set(dCostTable);
      tokenCount = runOptimalParseWasm(blockSize, stepBig);
    } else {
      tokenCount = optimalParseBlock(
        data,
        blockStart,
        blockEnd,
        matches,
        litCosts,
        lenCost,
        dCostTable,
        tokenLens,
        tokenDists,
        dpCost,
        dpFrom,
        dpDist
      );
    }

    litFreqs.fill(0);
    distFreqs.fill(0);
    litFreqs[256] = 1;

    let totalLit = 1;
    let totalDist = 0;
    const curTokenLens = useWasm ? wasmViews.tokenLens : tokenLens;
    const curTokenDists = useWasm ? wasmViews.tokenDists : tokenDists;
    for (let t = 0; t < tokenCount; t++) {
      const dist = curTokenDists[t];
      if (dist === 0) {
        litFreqs[curTokenLens[t]]++;
        totalLit++;
      } else {
        litFreqs[LENGTH_TO_CODE[curTokenLens[t]]]++;
        distFreqs[DIST_TO_CODE[dist]]++;
        totalLit++;
        totalDist++;
      }
    }

    const logTotalLit = Math.log2(totalLit);
    const logTotalDist = totalDist > 0 ? Math.log2(totalDist) : 0;
    for (let i = 0; i < 286; i++) {
      litCosts[i] = litFreqs[i] > 0 ? logTotalLit - Math.log2(litFreqs[i]) : 15;
    }
    for (let i = 0; i < 30; i++) {
      distCosts[i] = distFreqs[i] > 0 ? logTotalDist - Math.log2(distFreqs[i]) : 15;
    }
  }

  const finalTokenLens = useWasm ? wasmViews.tokenLens : tokenLens;
  const finalTokenDists = useWasm ? wasmViews.tokenDists : tokenDists;

  const litLengths = buildLengthLimitedTree(litFreqs, 15);
  const distLengths = buildLengthLimitedTree(distFreqs, 15);
  const litTree = buildCanonicalCodes(litLengths);
  const distTree = buildCanonicalCodes(distLengths);
  const dynHeader = prepareDynamicHeader(litTree, distTree);

  let dynBits = dynHeader.totalHeaderBits + litTree.lengths[256];
  let fixBits = 3 + FIXED_LIT_LENS[256];

  for (let t = 0; t < tokenCount; t++) {
    const dist = finalTokenDists[t];
    if (dist === 0) {
      const lit = finalTokenLens[t];
      dynBits += litTree.lengths[lit];
      fixBits += FIXED_LIT_LENS[lit];
    } else {
      const l = finalTokenLens[t];
      const lCode = LENGTH_TO_CODE[l];
      const lExtra = LENGTH_TO_EXTRA[l];

      const dCode = DIST_TO_CODE[dist];
      const dExtra = DIST_TO_EXTRA[dist];

      dynBits += litTree.lengths[lCode] + lExtra + distTree.lengths[dCode] + dExtra;
      fixBits += FIXED_LIT_LENS[lCode] + lExtra + FIXED_DIST_LENS[dCode] + dExtra;
    }
  }

  if (fixBits < dynBits) {
    return { isDynamic: false, tokenCount };
  } else {
    return {
      isDynamic: true,
      tokenCount,
      litTree,
      distTree,
      dynamicHeader: dynHeader,
    };
  }
}

function emitBlock(
  writer: BitWriter,
  plan: EncodedBlockPlan,
  tokenLens: Uint16Array,
  tokenDists: Uint16Array,
  isFinal: boolean
): void {
  const count = plan.tokenCount;
  if (plan.isDynamic) {
    writeDynamicHeader(writer, plan.dynamicHeader, isFinal);
    const litTree = plan.litTree;
    const distTree = plan.distTree;

    for (let t = 0; t < count; t++) {
      const dist = tokenDists[t];
      if (dist === 0) {
        const lit = tokenLens[t];
        writer.writeBits(litTree.reversedCodes[lit], litTree.lengths[lit]);
      } else {
        const l = tokenLens[t];
        const lCode = LENGTH_TO_CODE[l];
        writer.writeBits(litTree.reversedCodes[lCode], litTree.lengths[lCode]);
        if (LENGTH_TO_EXTRA[l] > 0) {
          writer.writeBits(l - LENGTH_TO_BASE[l], LENGTH_TO_EXTRA[l]);
        }

        const dCode = DIST_TO_CODE[dist];
        writer.writeBits(distTree.reversedCodes[dCode], distTree.lengths[dCode]);
        if (DIST_TO_EXTRA[dist] > 0) {
          writer.writeBits(dist - DIST_TO_BASE[dist], DIST_TO_EXTRA[dist]);
        }
      }
    }
    writer.writeBits(litTree.reversedCodes[256], litTree.lengths[256]);
  } else {
    writeFixedHeader(writer, isFinal);
    for (let t = 0; t < count; t++) {
      const dist = tokenDists[t];
      if (dist === 0) {
        const lit = tokenLens[t];
        writer.writeBits(FIXED_LIT_CODES[lit], FIXED_LIT_LENS[lit]);
      } else {
        const l = tokenLens[t];
        const lCode = LENGTH_TO_CODE[l];
        writer.writeBits(FIXED_LIT_CODES[lCode], FIXED_LIT_LENS[lCode]);
        if (LENGTH_TO_EXTRA[l] > 0) {
          writer.writeBits(l - LENGTH_TO_BASE[l], LENGTH_TO_EXTRA[l]);
        }

        const dCode = DIST_TO_CODE[dist];
        writer.writeBits(FIXED_DIST_CODES[dCode], FIXED_DIST_LENS[dCode]);
        if (DIST_TO_EXTRA[dist] > 0) {
          writer.writeBits(dist - DIST_TO_BASE[dist], DIST_TO_EXTRA[dist]);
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
  const stepBig = options.stepBig ?? 4;

  const len = data.length;
  if (len === 0) {
    const out = new Uint8Array(6);
    out[0] = 0x78; out[1] = 0x01; out[2] = 0x01; out[3] = 0x00; out[4] = 0x00; out[5] = 0x00;
    return out;
  }

  const same = computeSame(data);

  let blockRanges: [number, number][] = options.blockRanges ?? [];
  if (blockRanges.length === 0) {
    if (splitBlocks && options.rowBytes && options.numRows) {
      const th = options.splitThreshold ?? 150;
      const mbb = options.maxBlockBytes ?? 1000000;
      blockRanges = findBlockRangesGreedy(data, same, options.rowBytes, options.numRows, len, 2, th, 5, mbb);
    } else if (splitBlocks && len >= 131072) {
      const mid = (len >>> 1) & ~0x7ff;
      blockRanges.push([0, mid]);
      blockRanges.push([mid, len]);
    } else {
      blockRanges.push([0, len]);
    }
  }

  let maxBlockSize = 0;
  for (let b = 0; b < blockRanges.length; b++) {
    const sz = blockRanges[b][1] - blockRanges[b][0];
    if (sz > maxBlockSize) maxBlockSize = sz;
  }

  initWasm();
  const useWasmGlobal = isWasmAvailable();

  // Preallocate reusable scratch arrays only if WASM is not active
  const dpCost = useWasmGlobal ? new Float32Array(0) : new Float32Array(maxBlockSize + 1);
  const dpFrom = useWasmGlobal ? new Int32Array(0) : new Int32Array(maxBlockSize + 1);
  const dpDist = useWasmGlobal ? new Uint16Array(0) : new Uint16Array(maxBlockSize + 1);
  const tokenLens = useWasmGlobal ? new Uint16Array(0) : new Uint16Array(maxBlockSize);
  const tokenDists = useWasmGlobal ? new Uint16Array(0) : new Uint16Array(maxBlockSize);
  const lenCost = new Float32Array(259);
  const dCostTable = new Float32Array(32769);

  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(WINDOW_SIZE).fill(-1);

  const writer = new BitWriter(Math.max(65536, len >>> 1));
  writer.buf[0] = 0x78;
  writer.buf[1] = 0xda;
  writer.pos = 2;

  // Stream each block sequentially: compute matches, plan, emit, and discard block matches immediately
  for (let b = 0; b < blockRanges.length; b++) {
    const [bStart, bEnd] = blockRanges[b];
    const bSize = bEnd - bStart;
    const isFinal = b === blockRanges.length - 1;

    let wasmViews: WasmBlockViews | null = null;
    let matches: BlockMatches;
    if (isWasmAvailable() && ensureWasmMemoryForBlock(bSize)) {
      wasmViews = getWasmBlockViews(bSize);
      matches = findBlockMatches(data, bStart, bEnd, head, prev, same, maxChain, {
        matchCount: wasmViews.matchCount,
        matchLens: wasmViews.matchLens,
        matchDists: wasmViews.matchDists,
      });
    } else {
      matches = findBlockMatches(data, bStart, bEnd, head, prev, same, maxChain);
    }

    const plan = planBlock(
      data,
      bStart,
      bEnd,
      matches,
      numIterations,
      tokenLens,
      tokenDists,
      dpCost,
      dpFrom,
      dpDist,
      lenCost,
      dCostTable,
      wasmViews,
      stepBig
    );
    const finalTokenLens = wasmViews ? wasmViews.tokenLens : tokenLens;
    const finalTokenDists = wasmViews ? wasmViews.tokenDists : tokenDists;
    emitBlock(writer, plan, finalTokenLens, finalTokenDists, isFinal);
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

  return writer.buf.subarray(0, writer.pos);
}
