// Deflate RFC 1951 tables and constants.

// Permutation of code length tree codes in dynamic block header
export const CL_ORDER = Object.freeze([
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
]);

// Length code base values (codes 257..285)
export const LENGTH_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59,
  67, 83, 99, 115, 131, 163, 195, 227, 258,
]);

// Length code extra bits (codes 257..285)
export const LENGTH_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3,
  4, 4, 4, 4, 5, 5, 5, 5, 0,
]);

// Distance code base values (codes 0..29)
export const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385,
  513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);

// Distance code extra bits (codes 0..29)
export const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8,
  9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]);

// Fast LUT: map length (3..258) to code (257..285)
export const LENGTH_TO_CODE = new Uint16Array(259);
export const LENGTH_TO_EXTRA = new Uint8Array(259);
export const LENGTH_TO_BASE = new Uint16Array(259);

(() => {
  for (let c = 0; c < 29; c++) {
    const base = LENGTH_BASE[c];
    const extra = LENGTH_EXTRA[c];
    const maxLen = c === 28 ? 258 : LENGTH_BASE[c + 1] - 1;
    for (let l = base; l <= maxLen; l++) {
      LENGTH_TO_CODE[l] = 257 + c;
      LENGTH_TO_EXTRA[l] = extra;
      LENGTH_TO_BASE[l] = base;
    }
  }
})();

// Fast LUT: map distance (1..32768) to code (0..29)
export const DIST_TO_CODE = new Uint8Array(32769);
export const DIST_TO_EXTRA = new Uint8Array(32769);
export const DIST_TO_BASE = new Uint16Array(32769);

(() => {
  for (let c = 0; c < 30; c++) {
    const base = DIST_BASE[c];
    const extra = DIST_EXTRA[c];
    const maxDist = c === 29 ? 32768 : DIST_BASE[c + 1] - 1;
    for (let d = base; d <= maxDist; d++) {
      DIST_TO_CODE[d] = c;
      DIST_TO_EXTRA[d] = extra;
      DIST_TO_BASE[d] = base;
    }
  }
})();

// Reverse bits of an integer (up to 16 bits)
export function reverseBits(val: number, bits: number): number {
  let res = 0;
  for (let i = 0; i < bits; i++) {
    res = (res << 1) | (val & 1);
    val >>>= 1;
  }
  return res;
}
