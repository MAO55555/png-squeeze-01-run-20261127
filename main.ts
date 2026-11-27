import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng, createPng } from './src/png.ts';
import { screenBest } from './src/screen.ts';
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

  // 1. Fast screening with zlib-9 across candidate forms and filter strategies
  const screened = screenBest(rgba, width, height, { enableBrute: true, zlibLevel: 9 });

  // 2. Deterministic budgeting derived from colour type and screened filter choice
  let finalIdat = screened.zlibStream;
  const ct = screened.form.colourType;
  const choice = screened.choice;

  let maxChain = 128;
  let numIterations = 2;
  let splitBlocks = false;

  if (ct === 3) {
    // Palette screenshots (i001, i005): compact raster, high returns from deep chains
    maxChain = 512;
    numIterations = 3;
    splitBlocks = true;
  } else if (ct === 0) {
    // Greyscale screenshots (i004, i008)
    maxChain = 512;
    numIterations = 2;
    splitBlocks = choice === 'brute';
  } else if (ct === 2) {
    // RGB screenshots (i002, i006)
    if (choice === 0) {
      maxChain = 256;
      numIterations = 2;
      splitBlocks = true;
    } else {
      maxChain = 128;
      numIterations = 3;
      splitBlocks = false;
    }
  } else if (ct === 6) {
    // RGBA screenshots with alpha (i003, i007)
    maxChain = 256;
    numIterations = choice === 'brute' ? 3 : 2;
    splitBlocks = true;
  }

  try {
    const z = deflateZopfli(screened.filteredData, {
      maxChain,
      numIterations,
      splitBlocks,
    });
    if (z.length < finalIdat.length) {
      finalIdat = z;
    }
  } catch (err: any) {
    console.error(`[WARN] Zopfli failed for ${id}: ${err?.message}, keeping best screened stream`);
  }

  // 3. Assemble PNG with chunk structure
  let finalPng = createPng(
    width,
    height,
    screened.form.colourType,
    finalIdat,
    screened.form.plte,
    screened.form.trns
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
