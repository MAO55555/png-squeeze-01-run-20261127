import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng, createPng } from './src/png.ts';
import { screenTop, chunkOverhead } from './src/screen.ts';
import { deflateZopfli } from './src/deflate/zopfli.ts';
import { verifyLossless, emergencyStoredPng } from './src/verify.ts';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

interface InstanceMeta {
  id: string;
  width: number;
  height: number;
  ct: number;
  bpp: number;
  choice: string;
  zlibLen: number;
  bestFileBytes: number;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  inPath: string;
  outPath: string;
  rawPath: string;
}

function main(): void {
  const instances = readdirSync(INPUT_DIR).filter((d) => !d.startsWith('.')).sort();
  const metas: InstanceMeta[] = [];
  let totalZlib = 0;

  // Pass 1: Screen all instances, write early safe checkpoints, save filtered buffers to tmpfs
  for (const id of instances) {
    const inPath = join(INPUT_DIR, id, 'image.png');
    const outDir = join(OUTPUT_DIR, id);
    const outPath = join(outDir, 'image.png');
    mkdirSync(outDir, { recursive: true });

    const inputBytes = new Uint8Array(readFileSync(inPath));
    const decoded = decodePng(inputBytes);
    if (!decoded.ok || !decoded.rgba || !decoded.width || !decoded.height) {
      throw new Error(`Failed to decode input for ${id}: ${decoded.why}`);
    }

    const { width, height, rgba } = decoded;

    // Screen candidates at zlib level 6
    const candidates = screenTop(rgba, width, height, { enableBrute: true, zlibLevel: 6, topN: 1 });
    const target = candidates[0];
    candidates.length = 0;

    const bestIdat = target.zlibStream;
    const bestForm = target.form;
    const bestFileBytes = chunkOverhead(target.form) + 12 + target.zlibStream.length;

    // Write early valid screened PNG as a safe checkpoint
    const earlyPng = createPng(
      width,
      height,
      bestForm.colourType,
      bestIdat,
      bestForm.plte,
      bestForm.trns
    );
    writeFileSync(outPath, earlyPng);

    // Save filtered raster to tmpfs disk to keep V8 heap minimal
    const rawPath = join('/tmp', `${id}.raw`);
    writeFileSync(rawPath, target.filteredData);

    totalZlib += target.zlibStream.length;

    metas.push({
      id,
      width,
      height,
      ct: target.form.colourType,
      bpp: target.form.bpp,
      choice: target.choice,
      zlibLen: target.zlibStream.length,
      bestFileBytes,
      plte: target.form.plte,
      trns: target.form.trns,
      inPath,
      outPath,
      rawPath,
    });
  }

  // Pass 2: Deterministic size-based work budgeter and deep Zopfli compression
  const isHeavySet = totalZlib > 800000;
  const isVeryHeavySet = totalZlib > 1200000;

  for (const meta of metas) {
    const { id, width, height, ct, bpp, choice, zlibLen, plte, trns, inPath, outPath, rawPath } = meta;
    let bestFileBytes = meta.bestFileBytes;

    let maxChain = 256;
    let numIterations = 4;
    let splitThreshold = 150;
    let stepBig = 4;

    if (ct === 3) {
      // Palette screenshots (i001, i005): compact 1-byte raster, highest ROI
      maxChain = 512;
      numIterations = 9;
      splitThreshold = 100;
      stepBig = 1;
    } else if (ct === 0) {
      // Greyscale screenshots (i004, i008): 1-byte raster, high ROI
      if (choice === 'brute') {
        maxChain = 512;
        numIterations = isHeavySet && zlibLen > 80000 ? 11 : 14;
        splitThreshold = 150;
        stepBig = 4;
      } else {
        maxChain = 512;
        numIterations = 8;
        splitThreshold = 200;
        stepBig = 1;
      }
    } else if (ct === 2) {
      // RGB screenshots (i002, i006)
      if (choice === 'brute') {
        splitThreshold = 150;
        stepBig = 4;
        if (zlibLen > 400000) {
          maxChain = 192;
          numIterations = 8;
        } else if (zlibLen > 200000) {
          maxChain = isHeavySet ? 192 : 256;
          numIterations = isHeavySet ? 10 : 14;
        } else {
          maxChain = 256;
          numIterations = 14;
        }
      } else {
        maxChain = 384;
        numIterations = 6;
        splitThreshold = 150;
        stepBig = 1;
      }
    } else if (ct === 6) {
      // RGBA screenshots (i003, i007)
      if (choice === 'brute') {
        splitThreshold = 150;
        stepBig = 4;
        if (zlibLen > 250000) {
          maxChain = 192;
          numIterations = 9;
        } else if (zlibLen > 150000) {
          maxChain = 256;
          numIterations = isHeavySet ? 11 : 16;
        } else {
          maxChain = 384;
          numIterations = 19;
        }
      } else {
        if (isVeryHeavySet) {
          maxChain = 256;
          numIterations = 4;
          splitThreshold = 150;
          stepBig = 4;
        } else {
          maxChain = 256;
          numIterations = 5;
          splitThreshold = 120;
          stepBig = 2;
        }
      }
    }

    // Read filtered data from tmpfs
    const filteredData = new Uint8Array(readFileSync(rawPath));
    const maxBlockBytes = isHeavySet && zlibLen > 200000 ? 650000 : 1000000;

    // Primary Zopfli pass with dynamic block splitting
    let bestIdat: Uint8Array | null = null;
    try {
      const z1 = deflateZopfli(filteredData, {
        maxChain,
        numIterations,
        splitBlocks: true,
        rowBytes: width * bpp + 1,
        numRows: height,
        splitThreshold,
        stepBig,
        maxBlockBytes,
      });
      const fileBytes1 = (plte ? 12 + plte.length : 0) + (trns ? 12 + trns.length : 0) + 45 + z1.length;
      if (fileBytes1 < bestFileBytes) {
        bestIdat = z1;
        bestFileBytes = fileBytes1;
      }
    } catch (err: any) {
      console.error(`[WARN] Primary Zopfli failed for ${id}: ${err?.message}`);
    }

    // If Zopfli improved over screening checkpoint, assemble and verify
    if (bestIdat) {
      let finalPng = createPng(width, height, ct, bestIdat, plte, trns);

      // Verify lossless against original
      const origBytes = new Uint8Array(readFileSync(inPath));
      const origDecoded = decodePng(origBytes);
      if (origDecoded.ok && origDecoded.rgba) {
        const check = verifyLossless(finalPng, origDecoded.rgba, width, height);
        if (!check.valid) {
          console.error(`[WARN] Verification failed for ${id}: ${check.why}. Falling back to safe stored PNG.`);
          finalPng = emergencyStoredPng(origDecoded.rgba, width, height);
        }
      }

      writeFileSync(outPath, finalPng);
    }

    // Clean up tmpfs raw file
    try {
      unlinkSync(rawPath);
    } catch {
      // Ignore cleanup error
    }
  }
}

main();
