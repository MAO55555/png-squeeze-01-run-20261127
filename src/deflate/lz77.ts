// High-performance LZ77 with same-byte acceleration and compact Pareto match cache.

const WINDOW_SIZE = 32768;
const WINDOW_MASK = WINDOW_SIZE - 1;
const HASH_SIZE = 32768;
const HASH_MASK = HASH_SIZE - 1;
const MIN_MATCH = 3;
const MAX_MATCH = 258;

export function computeSame(data: Uint8Array): Uint16Array {
  const len = data.length;
  const same = new Uint16Array(len);
  for (let i = len - 1; i >= 0; i--) {
    if (i === len - 1) {
      same[i] = 1;
    } else if (data[i] === data[i + 1]) {
      same[i] = Math.min(65535, same[i + 1] + 1);
    } else {
      same[i] = 1;
    }
  }
  return same;
}

export const CAP_SHIFT = 3; // 8 matches per pos for maximum DP path optimization
export const MATCH_CAP = 1 << CAP_SHIFT;

export interface BlockMatches {
  matchCount: Uint8Array;
  matchLens: Uint16Array;  // (relPos << CAP_SHIFT) + matchIdx
  matchDists: Uint16Array; // (relPos << CAP_SHIFT) + matchIdx
}

export function findBlockMatches(
  data: Uint8Array,
  blockStart: number,
  blockEnd: number,
  head: Int32Array,
  prev: Int32Array,
  same: Uint16Array,
  maxChain = 128,
  outMatches?: BlockMatches
): BlockMatches {
  const blockSize = blockEnd - blockStart;
  const matchCount = outMatches ? outMatches.matchCount : new Uint8Array(blockSize);
  const matchLens = outMatches ? outMatches.matchLens : new Uint16Array(blockSize << CAP_SHIFT);
  const matchDists = outMatches ? outMatches.matchDists : new Uint16Array(blockSize << CAP_SHIFT);

  for (let pos = blockStart; pos < blockEnd; pos++) {
    const relPos = pos - blockStart;
    if (pos > data.length - MIN_MATCH) continue;

    const h = ((data[pos] << 10) ^ (data[pos + 1] << 5) ^ data[pos + 2]) & HASH_MASK;
    let matchPos = head[h];
    prev[pos & WINDOW_MASK] = matchPos;
    head[h] = pos;

    const maxL = Math.min(MAX_MATCH, blockEnd - pos);
    const base = relPos << CAP_SHIFT;

    let bestLen = 0;
    let count = 0;
    const sameRun = same[pos];

    // Same-byte shortcut: distance 1 is only valid if previous byte is identical
    if (pos > 0 && data[pos - 1] === data[pos] && sameRun >= MIN_MATCH) {
      const runL = Math.min(maxL, sameRun);
      matchLens[base] = runL;
      matchDists[base] = 1;
      count = 1;
      bestLen = runL;
      if (bestLen === MAX_MATCH) {
        matchCount[relPos] = count;
        continue;
      }
    }

    let chain = 0;
    while (matchPos !== -1 && chain < maxChain) {
      const dist = pos - matchPos;
      if (dist > WINDOW_SIZE || dist <= 0) break;

      if (bestLen < MIN_MATCH || data[matchPos + bestLen] === data[pos + bestLen]) {
        if (
          data[matchPos] === data[pos] &&
          data[matchPos + 1] === data[pos + 1] &&
          data[matchPos + 2] === data[pos + 2]
        ) {
          let l = Math.min(sameRun, same[matchPos]);
          while (l < maxL && data[matchPos + l] === data[pos + l]) {
            l++;
          }

          if (l > bestLen) {
            if (count < MATCH_CAP) {
              matchLens[base + count] = l;
              matchDists[base + count] = dist;
              count++;
            } else {
              matchLens[base + MATCH_CAP - 1] = l;
              matchDists[base + MATCH_CAP - 1] = dist;
            }
            bestLen = l;
            if (l === MAX_MATCH) break;
          }
        }
      }

      matchPos = prev[matchPos & WINDOW_MASK];
      chain++;
    }

    matchCount[relPos] = count;
  }

  return { matchCount, matchLens, matchDists };
}
