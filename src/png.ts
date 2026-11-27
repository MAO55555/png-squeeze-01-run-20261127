// PNG codec: decoder, chunk encoder, CRC-32, Adler-32, and row filters.
import { inflateSync } from 'node:zlib';

export const PNG_SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

export const CHANNELS: Record<number, number> = Object.freeze({
  0: 1, // Greyscale
  2: 3, // RGB
  3: 1, // Palette
  4: 2, // Greyscale + Alpha
  6: 4, // RGBA
});

export const VALID_CHUNKS = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);

// Precomputed CRC32 table
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[n] = c;
  }
  return t;
})();

export function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ -1) >>> 0;
}

export function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  const len = bytes.length;
  for (let i = 0; i < len; ) {
    const end = Math.min(len, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const ascii = (s: string) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

export interface Chunk {
  type: string;
  data: Uint8Array;
}

export function buildPng(chunks: [string, Uint8Array][]): Uint8Array {
  let totalSize = PNG_SIGNATURE.length;
  for (const [, data] of chunks) {
    totalSize += 12 + data.length; // 4 len + 4 type + data + 4 crc
  }
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);
  out.set(PNG_SIGNATURE, 0);

  let offset = PNG_SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(offset, data.length);
    out.set(ascii(type), offset + 4);
    out.set(data, offset + 8);
    view.setUint32(offset + 8 + data.length, crc32(out, offset + 4, offset + 8 + data.length));
    offset += 12 + data.length;
  }
  return out;
}

export function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // Bit depth 8 only
  d[9] = colourType;
  d[10] = 0; // Compression 0 (deflate)
  d[11] = 0; // Filter 0 (standard adaptive)
  d[12] = 0; // Interlace 0 (none)
  return d;
}

export function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/**
 * Filter row `cur` using filter `type` (0..4) into `out`.
 */
export function filterRow(
  type: number,
  cur: Uint8Array,
  prev: Uint8Array | null,
  bpp: number,
  out: Uint8Array
): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
    }
  } else if (type === 2) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (prev === null ? 0 : prev[i]);
    }
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((left + up) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

export interface DecodedImage {
  ok: boolean;
  why?: string;
  width?: number;
  height?: number;
  colourType?: number;
  rgba?: Uint8Array;
}

/**
 * Robust PNG decoder adhering exactly to the contest rules.
 */
export function decodePng(bytes: Uint8Array, expect: { width: number; height: number } | null = null): DecodedImage {
  if (!(bytes instanceof Uint8Array)) return { ok: false, why: 'Input is not Uint8Array' };
  if (bytes.length < PNG_SIGNATURE.length) return { ok: false, why: 'Too short for PNG signature' };
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return { ok: false, why: 'Invalid PNG signature' };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = PNG_SIGNATURE.length;
  let header: { width: number; height: number; depth: number; colourType: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  let idatDone = false;
  let ended = false;

  while (at < bytes.length) {
    if (ended) return { ok: false, why: 'Bytes after IEND' };
    if (at + 12 > bytes.length) return { ok: false, why: 'Chunk truncated' };
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return { ok: false, why: 'Chunk length exceeds file' };
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      return { ok: false, why: `CRC mismatch on ${type}` };
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;

    if (!VALID_CHUNKS.has(type)) return { ok: false, why: `Forbidden chunk ${type}` };
    if (header === null && type !== 'IHDR') return { ok: false, why: `First chunk is not IHDR` };
    if (type !== 'IDAT' && idatParts.length > 0) idatDone = true;

    if (type === 'IHDR') {
      if (header !== null) return { ok: false, why: 'Multiple IHDR' };
      if (len !== 13) return { ok: false, why: 'Invalid IHDR length' };
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = {
        width: dv.getUint32(0),
        height: dv.getUint32(4),
        depth: data[8],
        colourType: data[9],
      };
      if (header.width === 0 || header.height === 0) return { ok: false, why: 'Zero dimensions' };
      if (expect && (header.width !== expect.width || header.height !== expect.height)) {
        return { ok: false, why: `Dimensions mismatch: ${header.width}x${header.height} vs ${expect.width}x${expect.height}` };
      }
      if (header.depth !== 8) return { ok: false, why: `Bit depth ${header.depth} not 8` };
      if (CHANNELS[header.colourType] === undefined) return { ok: false, why: `Unsupported colour type ${header.colourType}` };
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) return { ok: false, why: 'Non-zero compression/filter/interlace' };
    } else if (type === 'PLTE') {
      if (palette !== null) return { ok: false, why: 'Multiple PLTE' };
      if (header!.colourType !== 3) return { ok: false, why: 'PLTE on non-palette type' };
      if (idatParts.length > 0) return { ok: false, why: 'PLTE after IDAT' };
      if (len === 0 || len % 3 !== 0 || len > 768) return { ok: false, why: 'Invalid PLTE length' };
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) return { ok: false, why: 'Multiple tRNS' };
      if (idatParts.length > 0) return { ok: false, why: 'tRNS after IDAT' };
      const ct = header!.colourType;
      if (ct === 3) {
        if (!palette) return { ok: false, why: 'tRNS before PLTE' };
        if (len > palette.length / 3) return { ok: false, why: 'tRNS longer than PLTE' };
      } else if (ct === 0 || ct === 2) {
        if (len !== (ct === 0 ? 2 : 6)) return { ok: false, why: 'Invalid tRNS length for type' };
      } else {
        return { ok: false, why: `tRNS not allowed for colour type ${ct}` };
      }
      trns = data;
    } else if (type === 'IDAT') {
      if (idatDone) return { ok: false, why: 'Non-contiguous IDAT' };
      if (header!.colourType === 3 && !palette) return { ok: false, why: 'IDAT before PLTE' };
      idatParts.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) return { ok: false, why: 'Non-empty IEND' };
      ended = true;
    }
  }

  if (!ended) return { ok: false, why: 'Missing IEND' };
  if (idatParts.length === 0) return { ok: false, why: 'Missing IDAT' };

  const { width, height, colourType } = header!;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expectedRaw = height * (stride + 1);

  let raw: Uint8Array;
  try {
    const combinedIdat = idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts);
    raw = inflateSync(combinedIdat, { maxOutputLength: expectedRaw + 1 });
  } catch (err: any) {
    return { ok: false, why: `IDAT inflation failed: ${err?.message}` };
  }

  if (raw.length !== expectedRaw) {
    return { ok: false, why: `Raw length mismatch: got ${raw.length}, expected ${expectedRaw}` };
  }

  // Unfilter scanlines
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return { ok: false, why: `Invalid filter type ${ft} at row ${y}` };
    const src = y * (stride + 1) + 1;
    const cur = y * stride;
    const prev = cur - stride;

    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), cur);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) {
        samples[cur + i] = raw[src + i] + (i >= bpp ? samples[cur + i - bpp] : 0);
      }
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) {
        samples[cur + i] = raw[src + i] + (y > 0 ? samples[prev + i] : 0);
      }
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        const left = i >= bpp ? samples[cur + i - bpp] : 0;
        const up = y > 0 ? samples[prev + i] : 0;
        samples[cur + i] = raw[src + i] + ((left + up) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[cur + i - bpp] : 0;
        const b = y > 0 ? samples[prev + i] : 0;
        const c = y > 0 && i >= bpp ? samples[prev + i - bpp] : 0;
        samples[cur + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }

  // Convert to canonical RGBA buffer
  const pixelCount = width * height;
  const rgba = new Uint8Array(pixelCount * 4);

  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns ? (trns[1] << 16) | (trns[3] << 8) | trns[5] : -1;
    for (let i = 0, s = 0, d = 0; i < pixelCount; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      const rgb = (samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2];
      rgba[d + 3] = rgb === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns ? trns[1] : -1;
    for (let i = 0, d = 0; i < pixelCount; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < pixelCount; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else if (colourType === 3) {
    const entries = palette!.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette![e * 3];
      lut[e * 4 + 1] = palette![e * 3 + 1];
      lut[e * 4 + 2] = palette![e * 3 + 2];
      lut[e * 4 + 3] = trns && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < pixelCount; i++, d += 4) {
      const idx = samples[i];
      if (idx >= entries) return { ok: false, why: `Palette index ${idx} out of range` };
      rgba[d] = lut[idx * 4];
      rgba[d + 1] = lut[idx * 4 + 1];
      rgba[d + 2] = lut[idx * 4 + 2];
      rgba[d + 3] = lut[idx * 4 + 3];
    }
  }

  return {
    ok: true,
    width,
    height,
    colourType,
    rgba,
  };
}

/**
 * Build complete PNG binary given chunks.
 */
export function createPng(
  width: number,
  height: number,
  colourType: number,
  idatStream: Uint8Array,
  plte: Uint8Array | null = null,
  trns: Uint8Array | null = null
): Uint8Array {
  const chunks: [string, Uint8Array][] = [
    ['IHDR', ihdrOf(width, height, colourType)],
  ];
  if (plte !== null) chunks.push(['PLTE', plte]);
  if (trns !== null) chunks.push(['tRNS', trns]);
  chunks.push(['IDAT', idatStream]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return buildPng(chunks);
}
