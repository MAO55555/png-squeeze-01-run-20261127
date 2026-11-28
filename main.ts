import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng, createPng } from './src/png.ts';
import { screenTop, chunkOverhead } from './src/screen.ts';
import { deflateZopfli } from './src/deflate/zopfli.ts';
import { verifyLossless, emergencyStoredPng } from './src/verify.ts';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

function processInstance(id: string): void {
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

  // 1. Screen candidates across forms and filters at standard scale level
  const candidates = screenTop(rgba, width, height, { enableBrute: true, zlibLevel: 6, topN: 2 });
  
  // When 'pairs' is ranked #1 (e.g. i006), brute force filter yields superior LZ77 repetitions
  let target = candidates[0];
  if (target.choice === 'pairs') {
    const bruteCand = candidates.find((c) => c.choice === 'brute');
    if (bruteCand) target = bruteCand;
  }
  candidates.length = 0; // Release unused candidate buffers immediately

  let bestIdat = target.zlibStream;
  let bestForm = target.form;
  let bestFileBytes = chunkOverhead(target.form) + 12 + target.zlibStream.length;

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

  const ct = target.form.colourType;
  const choice = target.choice;

  let maxChain = 256;
  let numIterations = 4;
  let splitThreshold = 150;
  let stepBig = 4;

  if (ct === 3) {
    // Palette screenshots (i001, i005): compact 1-byte raster, deep chains, stepBig=1
    maxChain = 512;
    numIterations = 11;
    splitThreshold = 100;
    stepBig = 1;
  } else if (ct === 0) {
    // Greyscale screenshots (i004, i008): 1-byte raster, deep chains
    if (choice === 'brute') {
      maxChain = 512;
      numIterations = 14;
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
      maxChain = 256;
      numIterations = 14;
      splitThreshold = 150;
      stepBig = 4;
    } else {
      maxChain = 384;
      numIterations = 8;
      splitThreshold = 150;
      stepBig = 2;
    }
  } else if (ct === 6) {
    // RGBA screenshots (i003, i007)
    if (choice === 'brute') {
      maxChain = 384;
      numIterations = 19;
      splitThreshold = 150;
      stepBig = 4;
    } else {
      maxChain = 256;
      numIterations = 7;
      splitThreshold = 120;
      stepBig = 2;
    }
  }

  // Primary Zopfli pass with dynamic block splitting
  try {
    const z1 = deflateZopfli(target.filteredData, {
      maxChain,
      numIterations,
      splitBlocks: true,
      rowBytes: width * target.form.bpp + 1,
      numRows: height,
      splitThreshold,
      stepBig,
    });
    const fileBytes1 = chunkOverhead(target.form) + 12 + z1.length;
    if (fileBytes1 < bestFileBytes) {
      bestIdat = z1;
      bestForm = target.form;
      bestFileBytes = fileBytes1;
    }
  } catch (err: any) {
    console.error(`[WARN] Primary Zopfli failed for ${id}: ${err?.message}`);
  }

  // 3. Assemble PNG with chunk structure
  let finalPng = createPng(
    width,
    height,
    bestForm.colourType,
    bestIdat,
    bestForm.plte,
    bestForm.trns
  );

  // 4. Roundtrip self-verification
  const check = verifyLossless(finalPng, rgba, width, height);
  if (!check.valid) {
    console.error(`[WARN] Verification failed for ${id}: ${check.why}. Falling back to safe stored PNG.`);
    finalPng = emergencyStoredPng(rgba, width, height);
  }

  writeFileSync(outPath, finalPng);
}

function main(): void {
  const instances = readdirSync(INPUT_DIR).filter((d) => !d.startsWith('.')).sort();
  for (const id of instances) {
    processInstance(id);
  }
}

main();
