// LZ77 hash chains and match finder for optimal parsing.

const WINDOW_SIZE = 32768;
const WINDOW_MASK = WINDOW_SIZE - 1;
const HASH_SIZE = 65536;
const HASH_MASK = HASH_SIZE - 1;
const MIN_MATCH = 3;
const MAX_MATCH = 258;

export interface MatchCache {
  maxLen: Uint16Array;
  maxDist: Uint16Array;
  altLen: Uint16Array;
  altDist: Uint16Array;
}

/**
 * Find matches for all positions in `data` up to `maxChain` depth.
 */
export function findMatches(data: Uint8Array, maxChain = 64): MatchCache {
  const len = data.length;
  const maxLen = new Uint16Array(len);
  const maxDist = new Uint16Array(len);
  const altLen = new Uint16Array(len);
  const altDist = new Uint16Array(len);

  if (len < MIN_MATCH) {
    return { maxLen, maxDist, altLen, altDist };
  }

  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(WINDOW_SIZE).fill(-1);

  // Initialize first 2 bytes into hash
  let h = ((data[0] << 5) ^ data[1]) & HASH_MASK;

  for (let i = 0; i < len; i++) {
    if (i <= len - MIN_MATCH) {
      h = ((h << 5) ^ data[i + 2]) & HASH_MASK;
      let matchPos = head[h];
      prev[i & WINDOW_MASK] = matchPos;
      head[h] = i;

      let bestLen = 0;
      let bestDist = 0;
      let secondLen = 0;
      let secondDist = 0;

      let chain = 0;
      const maxL = Math.min(MAX_MATCH, len - i);

      while (matchPos !== -1 && chain < maxChain) {
        const dist = i - matchPos;
        if (dist > WINDOW_SIZE || dist <= 0) break;

        // Fast rejection: check first and current best matching bytes
        if (
          data[matchPos + bestLen] === data[i + bestLen] &&
          data[matchPos] === data[i]
        ) {
          // Count match length
          let matchLen = 0;
          while (matchLen < maxL && data[matchPos + matchLen] === data[i + matchLen]) {
            matchLen++;
          }

          if (matchLen >= MIN_MATCH) {
            if (matchLen > bestLen) {
              if (bestLen >= MIN_MATCH && bestDist < dist) {
                secondLen = bestLen;
                secondDist = bestDist;
              }
              bestLen = matchLen;
              bestDist = dist;
              if (matchLen === MAX_MATCH) break;
            } else if (matchLen > secondLen && dist < bestDist) {
              secondLen = matchLen;
              secondDist = dist;
            }
          }
        }

        matchPos = prev[matchPos & WINDOW_MASK];
        chain++;
      }

      if (bestLen >= MIN_MATCH) {
        maxLen[i] = bestLen;
        maxDist[i] = bestDist;
      }
      if (secondLen >= MIN_MATCH) {
        altLen[i] = secondLen;
        altDist[i] = secondDist;
      }
    } else {
      // Remaining bytes near end of buffer
      prev[i & WINDOW_MASK] = -1;
    }
  }

  return { maxLen, maxDist, altLen, altDist };
}
