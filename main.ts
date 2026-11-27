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

  // 1. Screen best representation and filters with fast zlib-9
  const screened = screenBest(rgba, width, height, { enableBrute: true, zlibLevel: 9 });

  // 2. Deterministic Zopfli budgeting based on colour type
  let finalIdat = screened.zlibStream;
  const ct = screened.form.colourType;

  let maxChain = 0;
  let numIterations = 0;

  if (ct === 3) {
    // Palette: compact raster (~922 KB), maximum returns from deep search
    maxChain = 1536;
    numIterations = 3;
  } else if (ct === 6) {
    // Truecolour + alpha: benefits from optimal parse
    maxChain = 256;
    numIterations = 2;
  } else if (ct === 4) {
    // Grey + alpha
    maxChain = 384;
    numIterations = 2;
  } else {
    // Type 0 or Type 2: light targeted pass
    maxChain = 192;
    numIterations = 1;
  }

  if (maxChain > 0) {
    try {
      const zopfliStream = deflateZopfli(screened.filteredData, {
        maxChain,
        numIterations,
      });
      if (zopfliStream.length < finalIdat.length) {
        finalIdat = zopfliStream;
      }
    } catch (err: any) {
      console.error(`[WARN] Zopfli failed for ${id}: ${err?.message}, keeping zlib-9 stream`);
    }
  }

  // 3. Assemble PNG with chunk validation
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
