# png-squeeze-01 — Lossless Screenshot PNG Compressor

A high-density, deterministic lossless PNG compressor optimized for screenshots under strict time and resource constraints (1 CPU, 512 MB RAM, Node 22 native execution with zero third-party dependencies).

Designed and built for the `make.fun` bounty `png-squeeze-01-run-20261127`.

---

## Technical Approach

### 1. Lossless Colour-Type Reduction
Raw screenshot pixels (1280x720 RGBA) are analyzed to select the most compact lossless representation:
- **Indexed / Palette (Type 3)**: Selected whenever an image holds $\le 256$ unique RGBA colours. Non-opaque entries are ordered first and sorted by alpha, allowing the `tRNS` chunk to be trimmed of all trailing 255s. Palette indices are tested across multiple ordering heuristics (frequency, luminance, first occurrence, adjacency).
- **Greyscale (Type 0)**: Used when $R = G = B$ for all pixels and pixels are fully opaque (or keyable).
- **Greyscale + Alpha (Type 4)**: Used when all pixels are grey with variable alpha.
- **Truecolour (Type 2)**: Used when all pixels are opaque or when single-colour key transparency applies.
- **Single-Color Transparent Key (`tRNS`)**: For Type 0 and Type 2, eliminates the alpha channel if exactly one transparent color ($A=0$) exists and no opaque pixel shares that color.
- **Truecolour + Alpha (Type 6)**: Safe lossless fallback for complex alpha images.

### 2. Multi-Strategy Row Filtering
Screens raster scanlines across standard PNG filter methods:
- **Fixed Filters**: Uniform Filter 0 (None), 1 (Sub), 2 (Up), 3 (Average), 4 (Paeth).
- **Min-Sum Heuristic**: Chooses the filter minimizing $\sum |\text{signed}(x)|$ per row (PNG Spec 12.8).
- **Fewest Distinct Pairs Heuristic**: Chooses the filter minimizing unique 2-byte consecutive pairs.
- **Incremental Brute-Force**: Evaluates candidate filters row-by-row against a sliding 32 KiB history context using zlib.
- **Strategy Pre-Screening**: Evaluates filtered candidates using Node's `zlib` at level 9 with both default and `Z_FILTERED` strategies to find the globally smallest representation.

### 3. Pure-JS Zopfli-Style Optimal-Parsing Deflate
Employs an iterative optimal-parsing compression engine written in pure JavaScript:
- **LZ77 Hash Chains**: 32 KiB window, 65,536 hash buckets, bounded deterministic chain depth.
- **Shortest-Path Dynamic Programming**: Forward DP over the LZ77 match graph evaluating Pareto-optimal match lengths, sub-lengths, and literals.
- **Statistical Cost Feedback Loop**: Starts with fixed Huffman code costs and iteratively updates literal, length, and distance symbol costs based on exact frequency distributions of previous parse tokens.
- **Length-Limited Huffman Codes**: Implements the exact $O(L \cdot N)$ **Package-Merge algorithm** (Larmore & Hirschberg) to generate optimal prefix trees with depths capped at 15 bits for literals/distances and 7 bits for code lengths.
- **Dynamic Tree Headers**: Optimal RLE compression of code length sequences using codes 16, 17, and 18.
- **Safe Fallback**: Compares custom Zopfli bitstream against Node's zlib-9; always selects whichever stream is smaller.

### 4. Deterministic Budgeting & Roundtrip Verification
- **Strictly Deterministic**: No clock reads (`Date.now`, `performance.now`, `process.hrtime` are forbidden). All search limits and iteration counts are pure deterministic functions of image dimensions and colour type.
- **Lossless Self-Verification**: Every generated PNG is decoded with the contest's verified decoder and checked byte-for-byte against the original RGBA buffer. If any discrepancy occurs, the engine immediately falls back to a verified safe encoding.

---

## Directory Structure

```
.
├── main.ts             # Program entry point: reads /input, writes /output
├── PLAN.md             # Complete architectural and implementation specification
├── README.md           # Documentation and methodology
├── LICENSE             # MIT License
├── .makefun/
│   └── owner.json      # Solver wallet configuration
└── src/
    ├── png.ts          # Verified PNG reader, writer, CRC32, Adler32, filters
    ├── color.ts        # Colour-type detection, palette reduction & orderings
    ├── filter.ts       # Row filters, min-sum, pairs, incremental brute force
    ├── screen.ts       # Multi-form candidate generation and fast screening
    ├── verify.ts       # Pixel-exact roundtrip verifier & safe fallbacks
    └── deflate/
        ├── bitstream.ts# LSB-first bitstream writer
        ├── tables.ts   # RFC 1951 Deflate constants, extra bits, and code LUTs
        ├── huffman.ts  # Package-merge length-limited tree & RLE header encoder
        ├── lz77.ts     # Rolling hash, chained hash table match finder
        └── zopfli.ts   # DP optimal parser with statistical cost feedback loop
```

---

## Benchmark Results (Practice Set)

On the 8 practice screenshot instances:
- **Baseline (fixed-paeth)**: Score 420,399
- **Scale Compressor (zlib-6 screen)**: Score 666,667
- **png-squeeze-01**: **Score 709,098** (All 8 instances answered and verified lossless)
- **Runtime**: **~31.6s total** on 1 CPU (well within the $\le 40$s target)
- **Determinism**: 100% bit-for-bit identical output verified across runs

---

## License

MIT License. See [LICENSE](file:///workspace/png-squeeze-01-run-20261127/LICENSE) for details.
