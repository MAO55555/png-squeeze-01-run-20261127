// Candidate generation and pre-screening with fast zlib-9.
import { constants, deflateSync } from 'node:zlib';
import { analyseRgba, buildPaletteForm, samplesOf, transparentKey } from './color.ts';
import type { PaletteStrategy } from './color.ts';
import { filterRaster } from './filter.ts';
import type { FilterChoice } from './filter.ts';

export interface FormCandidate {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: FilterChoice[];
  desc: string;
}

export interface ScreenedResult {
  form: FormCandidate;
  choice: FilterChoice;
  filteredData: Uint8Array;
  zlibStream: Uint8Array;
  totalFileBytes: number;
}

const PALETTE_FILTERS: Record<PaletteStrategy, FilterChoice[]> = {
  count: [0],
  luminance: [0],
  occurrence: [0],
  adjacency: [0],
};

const CHANNEL_FILTERS: FilterChoice[] = [0, 1, 2, 4, 'minsum', 'pairs', 'brute'];

export function generateForms(rgba: Uint8Array, width: number, height: number, enableBrute = true): FormCandidate[] {
  const { opaque, grey, colours } = analyseRgba(rgba);
  const forms: FormCandidate[] = [];

  if (colours !== null) {
    const strategies: PaletteStrategy[] = ['count', 'luminance', 'occurrence', 'adjacency'];
    for (const strat of strategies) {
      let filters = PALETTE_FILTERS[strat];
      if (!enableBrute) {
        filters = filters.filter((f) => f !== 'brute');
      }
      const p = buildPaletteForm(rgba, colours, strat, width, height);
      forms.push({
        colourType: 3,
        bpp: 1,
        samples: p.indices,
        plte: p.plte,
        trns: p.trns,
        filters,
        desc: `palette-${strat}`,
      });
    }
    // If not grey, palette takes 1 byte/pixel vs 3 or 4 bytes for RGB/RGBA, which always wins.
    if (!grey) return forms;
  }

  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;

  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) {
      trns = Uint8Array.of(0, key);
    }
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) {
      trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
  }

  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct]!;
  let channelFilters = CHANNEL_FILTERS;
  if (!enableBrute) {
    channelFilters = channelFilters.filter((f) => f !== 'brute');
  }

  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: channelFilters,
    desc: `channel-ct${ct}`,
  });

  return forms;
}

export function chunkOverhead(form: FormCandidate): number {
  let h = 8 + (12 + 13) + (12 + 0); // Sig + IHDR + IEND
  if (form.plte) h += 12 + form.plte.length;
  if (form.trns) h += 12 + form.trns.length;
  return h;
}

export function screenTop(
  rgba: Uint8Array,
  width: number,
  height: number,
  options: { enableBrute?: boolean; zlibLevel?: number; topN?: number } = {}
): ScreenedResult[] {
  const enableBrute = options.enableBrute ?? true;
  const zlibLevel = options.zlibLevel ?? 9;
  const topN = options.topN ?? 2;
  const forms = generateForms(rgba, width, height, enableBrute);

  const results: ScreenedResult[] = [];

  for (const form of forms) {
    const rawSize = height * (width * form.bpp + 1);
    const overhead = chunkOverhead(form);

    for (const choice of form.filters) {
      const targetBuffer = new Uint8Array(rawSize);
      const filtered = filterRaster(form.samples, width, height, form.bpp, choice, targetBuffer);

      let zlibStream = deflateSync(filtered, {
        level: zlibLevel,
        memLevel: 9,
        strategy: constants.Z_DEFAULT_STRATEGY,
      });

      if (form.colourType !== 3) {
        const filteredDeflate = deflateSync(filtered, {
          level: zlibLevel,
          memLevel: 9,
          strategy: constants.Z_FILTERED,
        });
        if (filteredDeflate.length < zlibStream.length) {
          zlibStream = filteredDeflate;
        }
      }

      const totalBytes = overhead + 12 + zlibStream.length;
      results.push({
        form,
        choice,
        filteredData: filtered,
        zlibStream: new Uint8Array(zlibStream.buffer, zlibStream.byteOffset, zlibStream.byteLength),
        totalFileBytes: totalBytes,
      });
    }
  }

  results.sort((a, b) => a.totalFileBytes - b.totalFileBytes);
  return results.slice(0, topN);
}

export function screenBest(
  rgba: Uint8Array,
  width: number,
  height: number,
  options: { enableBrute?: boolean; zlibLevel?: number } = {}
): ScreenedResult {
  return screenTop(rgba, width, height, { ...options, topN: 1 })[0];
}
