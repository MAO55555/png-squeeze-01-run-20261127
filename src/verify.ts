// Verification and fallback safety net.
import { decodePng, createPng } from './png.ts';
import { deflateSync } from 'node:zlib';

export interface VerificationResult {
  valid: boolean;
  why?: string;
  bytes: number;
}

/**
 * Verify that `pngBytes` decodes to the exact same RGBA pixels as `sourceRgba`.
 */
export function verifyLossless(
  pngBytes: Uint8Array,
  sourceRgba: Uint8Array,
  width: number,
  height: number
): VerificationResult {
  const decoded = decodePng(pngBytes, { width, height });
  if (!decoded.ok || !decoded.rgba) {
    return { valid: false, why: `Failed to decode generated PNG: ${decoded.why}`, bytes: pngBytes.length };
  }

  const decRgba = decoded.rgba;
  if (decRgba.length !== sourceRgba.length) {
    return { valid: false, why: `Pixel buffer length mismatch: ${decRgba.length} vs ${sourceRgba.length}`, bytes: pngBytes.length };
  }

  const len = sourceRgba.length;
  for (let i = 0; i < len; i += 4) {
    if (
      decRgba[i] !== sourceRgba[i] ||
      decRgba[i + 1] !== sourceRgba[i + 1] ||
      decRgba[i + 2] !== sourceRgba[i + 2] ||
      decRgba[i + 3] !== sourceRgba[i + 3]
    ) {
      const px = i / 4;
      const x = px % width;
      const y = Math.floor(px / width);
      return {
        valid: false,
        why: `Pixel mismatch at (${x}, ${y}): got [${decRgba[i]}, ${decRgba[i+1]}, ${decRgba[i+2]}, ${decRgba[i+3]}] expected [${sourceRgba[i]}, ${sourceRgba[i+1]}, ${sourceRgba[i+2]}, ${sourceRgba[i+3]}]`,
        bytes: pngBytes.length,
      };
    }
  }

  return { valid: true, bytes: pngBytes.length };
}

/**
 * Unfiltered stored PNG as ultimate safe emergency fallback.
 */
export function emergencyStoredPng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const stride = width * 4;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const idat = deflateSync(raw, { level: 9, memLevel: 9 });
  return createPng(width, height, 6, idat, null, null);
}
