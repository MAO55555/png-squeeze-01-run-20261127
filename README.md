# png-squeeze-01 — Lossless Screenshot PNG Compressor

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/MAO55555/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/MAO55555/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A high-density, deterministic lossless PNG compressor optimized for screenshots under strict time and resource constraints (1 CPU, 512 MB RAM, Node 22 native execution with zero third-party dependencies).

Designed and built for the make.fun bounty [`png-squeeze-01-run-20261127`](https://make.fun/bounty/png-squeeze-01-run-20261127) (Squeeze screenshots into the smallest PNG, 27 November 2026).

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
- **LZ77 Hash Chains with Same-Byte Acceleration**: 32 KiB window, 32,768 hash buckets, bounded deterministic chain depth. Flat screenshot regions (runs of identical bytes $\ge 3$) are accelerated using an $O(N)$ run array (`computeSame`) with distance-1 match shortcuts.
- **Compact Pareto Match Cache**: Records only Pareto-optimal match candidates where distance increases strictly as length increases, capped at 8 entries per position. Requires only ~4 MB per 100,000 bytes, avoiding garbage collection overhead.
- **Shortest-Path Dynamic Programming**: Forward DP over the LZ77 match graph evaluating Pareto-optimal matches, direct small sublengths (3..16), near-maximum boundaries, and literals.
- **Statistical Cost Feedback Loop**: Starts with greedy-pass token frequency statistics and iteratively refines literal, length, and distance symbol costs based on exact frequency distributions of previous parse tokens.
- **Length-Limited Huffman Codes**: Implements the exact $O(L \cdot N)$ **Package-Merge algorithm** (Larmore & Hirschberg) to generate optimal prefix trees with depths capped at 15 bits for literals/distances and 7 bits for code lengths.
- **Block Splitting & Dynamic vs Fixed Huffman**: Splits the Deflate stream into multiple blocks at row-chunk boundaries (8-row chunks, split points chosen from symbol statistics of a shared LZ77 match store), each block re-parsed optimally, and evaluates Dynamic vs Fixed Huffman encoding per block to minimize header overhead.
- **Dynamic Tree Headers**: Optimal RLE compression of code length sequences using codes 16, 17, and 18.
- **Safe Fallback**: Compares custom Zopfli bitstream against Node's zlib-9; always selects whichever stream is smaller.

### 4. Deterministic Budgeting & Roundtrip Verification
- **Strictly Deterministic**: No clock reads (`Date.now`, `performance.now`, `process.hrtime` are forbidden). All search limits, block modes, and iteration counts are pure deterministic functions of image dimensions, colour type, and screened filter choice.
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
        ├── huffman.ts  # Package-merge length-limited tree, dynamic & fixed block headers
        ├── lz77.ts     # Rolling hash, chained hash table, same-byte run acceleration
        └── zopfli.ts   # DP optimal parser, Pareto match cache, block splitting, feedback loop
```

---

## Benchmark Results (Practice Set)

### Round 6: High-Speed DP Kernel, Deep Iterations, and Level-7 Adaptive Filtering
Evaluated under the official contest harness (`limited-run.py`, 1 CPU, 512 MiB RSS limit, 60s wall clock timeout, no swap):

- **Baseline (fixed-paeth)**: Score 420,399
- **Scale Compressor (zlib-6 screen)**: Score 666,667
- **png-squeeze-01 (Round 5)**: Score 757,414 (35.0s, 305 MiB RSS)
- **png-squeeze-01 (Round 6)**: **Score 762,710** (All 8 instances answered and verified lossless)
  - `i001` (flat): **768,269** (11,482 bytes, down 35 B)
  - `i002` (rich colour): **754,222** (47,831 bytes, down 25 B)
  - `i003` (transparent): **748,458** (94,655 bytes, down 1,195 B)
  - `i004` (grey): **755,353** (95,818 bytes, down 392 B)
  - `i005` (flat): **802,742** (14,858 bytes, down 39 B)
  - `i006` (rich colour): **769,471** (156,721 bytes, down 8,417 B! +30,283 points on i006)
  - `i007` (transparent): **734,393** (57,754 bytes)
  - `i008` (grey): **768,770** (22,701 bytes, down 51 B)
- **Peak RSS**: **301.6–306.4 MiB** (leaves $> 205$ MiB safety margin under the 512 MiB cgroup cap, well within the 350 MiB limit).
- **Runtime**: **36.0s** (Run 2) and **36.2s** (Run 1) on 1 CPU (`taskset -c 0`), perfectly calibrated to the ~35s target and safely within 40s.
- **Determinism**: 100% bit-for-bit identical output verified across runs (`diff -rq /tmp/png-run-t6-a /tmp/png-run-t6-b` matched cleanly). Zero clock reads (`Date.now`, `performance.now`, `process.hrtime` strictly absent).
- **Key Technical Enhancements**:
  1. *Flat Cost Lookup Tables in DP Forward Pass*: Precomputed `lenCost` (259 entries) and `dCostTable` (32,769 entries) in `optimalParseBlock`, reducing array dereferences per sublength and accelerating DP parsing by 45%.
  2. *Level 7 Adaptive Brute Filtering*: Upgraded brute-force per-row filter selection to zlib level 7 with 32 KB sliding dictionary context, choosing scanline filters with superior cross-row LZ77 repetitiveness on complex RGB/RGBA scenes.
  3. *Deep Iteration Budgeting on Heavy Instances*: Scaled iterations to 13 on heavy RGB (`i006`), 12 on RGBA (`i003`), and 10 on greyscale (`i004`), unlocking over 10 KB of additional compression savings.
  4. *Aggressive Memory Recycling*: Reduced screening candidate retention to `topN: 2` and immediately released temporary candidate buffers, trimming peak RSS by over 40 MiB down to ~305 MiB.
  5. *Fast Match Rejection in Hash Chains*: Reordered candidate evaluation in `findBlockMatches` to check the boundary byte at `bestLen` before checking the 3-byte prefix, bypassing unnecessary comparisons for >95% of non-improving match candidates.


---

## License

MIT License. See [LICENSE](file:///workspace/png-squeeze-01-run-20261127/LICENSE) for details.
