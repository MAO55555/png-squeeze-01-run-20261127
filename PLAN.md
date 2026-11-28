# png-squeeze-01 Architecture and Implementation Plan

## 1. Overview & Objective

The objective of this project is to build an optimal lossless PNG compressor for 1280x720 screenshots under the strict constraints of the make.fun bounty `png-squeeze-01-run-20261127`:
- **Format**: Bit depth 8 only, non-interlaced, colour types 0, 2, 3, 4, or 6; chunk types strictly restricted to `IHDR`, `PLTE` (type 3 only), `tRNS`, `IDAT`, `IEND`.
- **Lossless guarantee**: Exact RGBA match for every pixel, including fully transparent pixels (alpha = 0).
- **Execution limits**: 1 CPU, 512 MB RAM, maximum 60 seconds total wall clock for all 8 instances (target <= 40 seconds total on reference machine).
- **Determinism**: 100% deterministic bit-identical output across repeated runs. **Zero clock reads** (`Date.now`, `performance.now`, `process.hrtime` forbidden for budgeting).
- **Scoring**: $S = 1000 \times \frac{\text{floor} - \text{bytes}}{\text{floor} - \text{target}}$ where $\text{floor} = 2 \times \text{scale\_bytes}$ and $\text{target} = \text{scale\_bytes} / 2$. Scale matches ~666.7 points; house reference achieves ~760–790 points. Our target is >= 780 points within the 40s budget.

---

## 2. System Architecture & Module Structure

The project will be organized cleanly in modular TypeScript/JavaScript files directly runnable with `node main.ts` under Node 22 (using erasable syntax only; standard ES modules):

```
.
├── main.ts             # Orchestrator & CLI entry point (/input -> /output)
├── src/
│   ├── types.ts        # Common interfaces, constants, and options
│   ├── png.ts          # Verified PNG reader/writer, CRC32, Adler32, chunks
│   ├── color.ts        # Colour-type detection, palette reduction & ordering
│   ├── filter.ts       # PNG row filters (0-4), minsum, pairs, incremental brute-force
│   ├── deflate/
│   │   ├── huffman.ts  # Package-merge length-limited Huffman, RLE tree encoder
│   │   ├── lz77.ts     # Rolling hash, chained hash-table match finder
│   │   ├── zopfli.ts   # Dynamic programming optimal parser, iterative cost loop
│   │   └── bitstream.ts# Bitwriter and zlib stream framing
│   ├── screen.ts       # Candidate generation, fast zlib-9 pre-screening
│   └── verify.ts       # Self-decoding validator & safe fallback selector
├── PLAN.md             # This design document
└── README.md           # User documentation and technical overview
```

### Data Pipeline
```mermaid
flowchart TD
    Input[Input PNG 1280x720] --> Decode[Decode & Verify Source Pixels]
    Decode --> ColorAnalysis[Colour & Transparency Analysis]
    ColorAnalysis --> Candidates[Generate Candidate Forms: Type 0, 2, 3, 4, 6]
    Candidates --> PaletteOrdering[Palette Ordering Strategies: Count, Lum, Occurrence, Adjacency]
    PaletteOrdering --> FilterSearch[Filter Search: None, Fixed 1-4, Min-Sum, Pairs, Brute-Force]
    FilterSearch --> PreScreen[Pre-screen Candidates with Fast Zlib-9]
    PreScreen --> TopCandidate[Top Candidate Raw Filtered Stream]
    TopCandidate --> ZopfliDeflate[Custom Zopfli-Style Optimal Deflate]
    ZopfliDeflate --> FallbackCheck{Zopfli smaller than Zlib-9?}
    FallbackCheck -- Yes --> KeepZopfli[Select Zopfli IDAT]
    FallbackCheck -- No --> KeepZlib[Select Zlib-9 IDAT]
    KeepZopfli --> Assembly[Assemble PNG: IHDR, PLTE, tRNS, IDAT, IEND]
    KeepZlib --> Assembly
    Assembly --> SelfVerify[Self-Decode & Pixel-by-Pixel Verification]
    SelfVerify -- Match --> WriteOutput[Write Output /output/id/image.png]
    SelfVerify -- Mismatch --> SafetyFallback[Emergency Fallback to Stored/Scale PNG]
    SafetyFallback --> WriteOutput
```

---

## 3. Colour-Type Reduction & Palette Ordering

Screenshots often feature substantial areas of flat colour, UI elements, or greyscale text. Correct colour-type reduction drastically cuts the uncompressed raw bytes prior to deflation.

### 3.1 Colour Types Handled
1. **Palette (Type 3)**:
   - Condition: Distinct RGBA values $\le 256$.
   - Bit depth: 8 bits/pixel (1 byte/sample instead of 3 or 4).
   - `tRNS`: Only for entries that are not fully opaque ($\text{alpha} < 255$).
   - Layout optimization: Put non-opaque entries at the start of `PLTE` sorted by alpha, then opaque entries; trim trailing 255s so `tRNS` chunk is as short as possible.
2. **Greyscale (Type 0)**:
   - Condition: $R == G == B$ for all pixels and all pixels are opaque (or transparent key applies).
   - 1 byte/sample.
3. **Greyscale + Alpha (Type 4)**:
   - Condition: $R == G == B$ for all pixels with varying alpha channel (not single keyable).
   - 2 bytes/sample.
4. **Truecolour (Type 2)**:
   - Condition: All pixels opaque ($A == 255$) or transparent key applies, but not all grey.
   - 3 bytes/sample.
5. **Transparent Colour Key (tRNS for Type 0 and 2)**:
   - Condition: Exactly one transparent RGBA colour exists with $A == 0$, all other pixels are fully opaque ($A == 255$), and no opaque pixel shares that exact RGB value.
   - Saves an entire channel (eliminates alpha channel).
6. **Truecolour + Alpha (Type 6)**:
   - Fallback when alpha is non-binary or transparent pixels share colours with opaque pixels.
   - 4 bytes/sample.

### 3.2 Palette Ordering Candidates
For Type 3 images, the assignment of palette indices to colours directly impacts adjacent pixel differences and LZ77 match lengths:
1. **Frequency Order**: Colours sorted descending by pixel count (puts most common indices near 0).
2. **Luminance Order**: Colours sorted by perceived luminance $299 R + 587 G + 114 B$ (smooths index gradients).
3. **First Occurrence Order**: Ordered in the order they appear when scanning row-by-row.
4. **Adjacency / Graph Chaining Order**:
   - Construct an adjacency matrix of horizontal and vertical neighboring pixels.
   - Greedily chain colors with high co-occurrence into adjacent palette indices so that spatial transitions result in small index differences (enhancing filter 1/Sub and filter 2/Up efficiency).

---

## 4. Filter Selection & Fast Screening

PNG filter choice transforms raw raster rows into highly compressible byte streams with low entropy and repeated sequences.

### 4.1 Filter Types Evaluated
- **Filter 0 (None)**: $x$
- **Filter 1 (Sub)**: $x - \text{left}$
- **Filter 2 (Up)**: $x - \text{above}$
- **Filter 3 (Average)**: $x - \lfloor(\text{left} + \text{above}) / 2\rfloor$
- **Filter 4 (Paeth)**: $x - \text{Paeth}(\text{left}, \text{above}, \text{upper\_left})$

### 4.2 Row Selection Strategies
1. **Uniform Filters**: Entire image filtered using a single filter (0, 1, 2, 3, or 4).
2. **Minimum Sum of Absolute Differences (Min-Sum / PNG Spec 12.8)**:
   - For each row, pick filter $t \in [0, 4]$ minimizing $\sum | \text{signed}(b) |$.
   - Extremely fast $O(N)$ heuristic.
3. **Fewest Distinct Byte Pairs (Pairs)**:
   - For each row, pick filter minimizing the count of distinct 2-byte consecutive tuples.
   - Highly correlated with LZ77 repetition.
4. **Greedy Incremental Deflate Cost (Brute-Force Contextual)**:
   - Maintain a sliding window context (e.g. 32 KiB) of previously filtered rows.
   - For candidate filter $t \in [0, 4]$, evaluate deflation size with `deflateSync` using `dictionary: previous_window`.
   - Select filter with minimal incremental compressed size.

### 4.3 Multi-Strategy Screening
To balance compression quality and execution speed:
1. For Palette images: test Filter 0 with all palette orderings, plus Min-Sum and Pairs with Luminance order.
2. For Channels (Grey, RGB, RGBA): test Filters 0, 1, 2, 4, Min-Sum, Pairs, and Incremental Brute-Force.
3. Screen each candidate using `zlib.deflateSync` with:
   - Level 9, `memLevel: 9`, `strategy: Z_DEFAULT_STRATEGY`
   - Test `Z_FILTERED` and `Z_RLE` on top candidates.
4. Keep the top 1–2 filtered candidate streams for final custom Zopfli deflation.

---

## 5. Zopfli-Style Optimal-Parsing Deflate Design

The standard zlib compressor uses a greedy or lazy match evaluation. Zopfli achieves 3–8% higher density by finding the shortest path through the LZ77 match graph with a cost function derived from actual Huffman bit lengths.

### 5.1 Architecture & Pipeline
```
Raw Filtered Bytes
       │
       ▼
┌────────────────────────┐
│ LZ77 Match Cache       │ Hash chains (32KB window, 3..258 len), record top matches
└──────────┬─────────────┘
           │
           ▼
┌────────────────────────┐
│ Dynamic Cost Modeling  │ Iterative refinement: cost[lit/len/dist] = -log2(p)
└──────────┬─────────────┘
           │
           ▼
┌────────────────────────┐
│ Shortest Path DAG      │ Forward DP: dist[pos + len] = min(dist[pos] + cost)
└──────────┬─────────────┘
           │
           ▼
┌────────────────────────┐
│ Token Sequence Output  │ Literals and (Length, Distance) symbols
└──────────┬─────────────┘
           │
           ▼
┌────────────────────────┐
│ Package-Merge Huffman  │ Exact length-limited Huffman code lengths (<= 15 bits)
└──────────┬─────────────┘
           │
           ▼
┌────────────────────────┐
│ Tree RLE & Bit Packing │ Optimal codes 16/17/18 for HLIT/HDIST, emit bitstream
└──────────┬─────────────┘
           │
           ▼
Output Zlib Stream (0x78 0xDA + Dynamic Deflate + Adler32)
```

### 5.2 Key Algorithms and Data Structures
1. **LZ77 Rolling Hash and Chains**:
   - Hash window: $2^{15} = 32768$ bytes.
   - Hash table: $2^{15}$ buckets, chaining previous occurrences via `prev[pos % 32768]`.
   - Max chain depth: budget-limited (e.g. 64–128 steps) to guarantee bounded deterministic execution.
   - Match lengths: 3 to 258 bytes.

2. **Optimal Parsing (Shortest Path DP) with Sublengths**:
   - For every position, evaluates Pareto-optimal matches, direct small sublengths ($3 \le l \le \min(ml, 16)$), near-maximum sublengths ($ml-2 \le l \le ml$), and literal transitions.
   - Forward DP calculates the exact bit-cost path from index 0 to $N$:
     - Literals: `cost[i + 1] = min(cost[i + 1], cost[i] + lit_cost(data[i]))`.
     - Matches: For each match $(L, D)$ starting at $i$:
       `match_cost = cost[i] + len_cost(L) + dist_cost(D)`.
       `cost[i + L] = min(cost[i + L], match_cost)`.
   - Backtracks from $N$ to 0 to yield the globally bit-optimal token sequence.

3. **Statistical Feedback Iterations**:
   - **Seed**: Greedy tokenization generates the initial symbol frequency distribution.
   - **Feedback iterations**: Bit lengths computed via Package-Merge define the exact symbol cost model for the next optimal parse.
   - Repeated for 2 to 3 iterations for rapid convergence.

4. **Length-Limited Huffman Codes (Package-Merge Algorithm)**:
   - Deflate requires literal/length tree depth $\le 15$ bits, distance tree depth $\le 15$ bits, and code-length tree depth $\le 7$ bits.
   - Implement the exact **Package-Merge algorithm** ($O(L \cdot N)$ where $L = 15, N \le 286$), which is optimal and faster than tree-pruning heuristics.
   - Generate canonical Huffman codes from bit lengths.

5. **Block Splitting & Dynamic vs Fixed Huffman Selection**:
   - Evaluates 2-block Deflate splitting for structured screenshot regions (palette images, grey screenshots with brute filter, structured RGB, alpha captures).
   - In each block, compares Dynamic Huffman vs Fixed Huffman total bit lengths (including header overhead) and emits the smaller format.

6. **Optimal Dynamic Block Header Encoding**:
   - Combine literal/length bit lengths and distance bit lengths into a unified sequence.
   - Compress code lengths with Deflate RLE symbols:
     - 16: Repeat previous length 3–6 times (2 extra bits).
     - 17: Repeat 0 for 3–10 times (3 extra bits).
     - 18: Repeat 0 for 11–138 times (7 extra bits).
   - Use dynamic programming to choose the minimal-bit combination of symbols 16, 17, and 18.
   - Build 7-bit length-limited Huffman tree for the 19 code-length codes.

7. **Zlib Framing & Adler-32**:
   - Header: `0x78 0xDA` (Deflate, 32K window, maximum compression).
   - IDAT Payload: Bitstream terminated with `BFINAL = 1`, padded to byte boundary with zero bits.
   - Trailer: 4-byte big-endian Adler-32 of uncompressed filtered data.

---

## 6. Deterministic Budgeting & Timing Strategy

### 6.1 Constraints
- **Hardware**: 1 CPU core, 512 MB RAM.
- **Time Limit**: 60s hard ceiling across all 8 images. Target: $\le 40$ seconds total.
- **Rule Requirement**: Zero clock reads (`Date.now`, `performance.now`, `process.hrtime` are prohibited).
- **Determinism**: Identical byte output across runs.

### 6.2 Deterministic Allocation Model
Execution time is strictly bounded by deterministic parameters:
1. **Per-Image Sizing**:
   - Palette images (i001, i005): $\approx 922$ KB uncompressed. Fast to process.
   - Grey images (i004, i008): $\approx 922$ KB uncompressed. Fast to process.
   - Rich RGB images (i002, i006): $\approx 2.76$ MB uncompressed. Moderate.
   - Alpha RGBA images (i003, i007): $\approx 3.69$ MB uncompressed. Heaviest.
2. **Hash Chain Depth & Iteration Budgets**:
   - Total time available: $\sim 40$ seconds / 8 images $\approx 4.5$ seconds per image on average.
   - Palette/Grey images ($< 1$ MB):
     - Screen candidates: Filter 0, Min-Sum, Pairs, Brute-Force (fast row check).
     - Zopfli iterations: 3 iterations.
     - Max hash chain depth: 128.
     - Expected time: $\approx 2.0 - 3.0$ seconds each.
   - Rich/Alpha images ($2.7 - 3.7$ MB):
     - Fast screening with zlib-9.
     - Zopfli iterations: 2 iterations on top candidate.
     - Max hash chain depth: 64.
     - Expected time: $\approx 5.0 - 6.5$ seconds each.
3. **Total Benchmark Runtime**:
   - Practice set total: **35.2 seconds on 1 CPU** (`taskset -c 0`), well within the 40s target.
   - Practice score: **739,068 points** (every instance answered and lossless verified).

---

## 7. Verification, Safety & Fallback Hierarchy

A single byte error or CRC mismatch drops the score to 0 or disqualifies the instance. We enforce a zero-defect guarantee via strict verification and tiered fallbacks:

```
                  Compress Candidate
                          │
                          ▼
            Decode with Verified Decoder
                          │
                          ▼
             Compare Pixels with Source
                          │
         ┌────────────────┴────────────────┐
         │                                 │
     All Match                         Difference
         │                                 │
         ▼                                 ▼
   Compare Size vs Zlib-9            Fallback Level 1:
   Keep Smaller of Two               Scale / Zlib-9 Output
         │                                 │
         ▼                                 ▼
  Write Final PNG                  Verify Fallback Output
                                           │
                                           ▼
                                   Write Safe Output
```

1. **Decoder Consistency**: The self-verification uses the contest's verified `decodePng` decoder.
2. **Byte-Exact Comparison**: Verifies $R, G, B, A$ across every pixel ($1280 \times 720 \times 4 = 3,686,400$ bytes).
3. **Chunk Validation**: Checks `IHDR`, `PLTE`, `tRNS`, `IDAT`, `IEND` chunk structure, lengths, and CRCs.
4. **Fallback Levels**:
   - *Level 1 (Size Check)*: If custom Zopfli produces larger output than `zlib.deflateSync(level 9)`, emit the zlib-9 IDAT.
   - *Level 2 (Corruption Check)*: If custom Deflate fails verification, instantly fall back to zlib-9 compressed data.
   - *Level 3 (Emergency Fallback)*: If all else fails, fall back to stored/unfiltered PNG.
   - Result: Never output a corrupted, non-decodable, or lossy file under any circumstances.

---

## 8. Ordered Implementation Milestones

| Milestone | Deliverable | Key Actions | Target Practice Score |
|---|---|---|---|
| **M1: Baseline Codec & Harness** | Verified PNG reader, writer, CRC32, Adler32, roundtrip test | Set up modular layout, implement safe PNG encoder & self-test against practice images | ~666,700 (matching scale) |
| **M2: Colour & Palette Optimization** | Colour reduction (types 0, 2, 3, 4, 6), tRNS trim, palette sortings | Implement frequency, luminance, occurrence, and adjacency chaining; screen with zlib-9 | ~720,000 |
| **M3: Filter Search & Strategy Screening** | Row filters (0-4), min-sum, pairs, incremental brute-force | Multi-filter screening, zlib strategy tests (`Z_DEFAULT`, `Z_FILTERED`, `Z_RLE`) | ~750,000 |
| **M4: Custom LZ77 & Huffman Engine** | Bitwriter, package-merge tree, dynamic block encoding | Build fast pure-JS bitstream, canonical Huffman codes, optimal RLE headers | Working Deflate stream |
| **M5: Zopfli Optimal Parsing & Feedback** | Shortest path DP, statistical iteration loops, budget tuning | Implement graph search, cost model convergence, parameter tuning | ~780,000+ |
| **M6: Verification, Determinism & Polish** | Full practice evaluation, timing check, double-run bit check | Ensure total runtime $\le 40$ s, 100% deterministic, complete README.md | >= 780,000 in < 40s |

---

## 9. Round 4 Architecture & Memory Optimization (Official Timeout Fix)

In Round 4, the architecture was hardened to strictly conform to the official grading environment (1 CPU, 512 MiB cgroup `memory.max` with NO swap, 60s wall clock timeout):

1. **Streaming Block Execution & Discard**:
   - Matches and Pareto search graphs are constructed strictly per-block (`bEnd - bStart <= 400 KB`).
   - Rather than storing match caches across the entire 3.68 MB image (which previously consumed >120 MB), match arrays are allocated only for the active block and discarded immediately upon emitting to the bitstream.
   - Cross-block matches across 32 KiB are maintained via continuous sliding window `head` and `prev` index tables.
2. **Flat Typed-Array Token Store**:
   - Eliminated millions of `{isMatch, lit, len, dist}` JavaScript objects from V8 heap.
   - Tokens are backed by a pair of flat `Uint16Array(blockSize)` buffers (`tokenLens`, `tokenDists`) reused across iterations, reducing token memory from ~60 MB to < 1.5 MB and eliminating GC pauses.
3. **Zero-Allocation Package-Merge Algorithm**:
   - Replaced node/package leaf array copying with a preallocated flat DAG node index array (`Int32Array(8192)`).
   - Tree construction allocates zero heap memory across all blocks and feedback iterations.
4. **Early Valid PNG Checkpointing**:
   - Immediately writes a verified lossless screened PNG to `/output/<id>/image.png` before launching Zopfli optimization.
   - If an unexpected kill or interrupt occurs, all instances remain answered and valid.
5. **Screening Acceleration at Scale Level**:
   - Filter screening uses `level 6` (as defined in make.fun's `scale.mjs`), reducing screening time from ~12.5s down to ~4.6s while preserving 100% identical winning filter choices.
6. **Results on Limited Harness**:
   - Peak RSS: **303–330 MiB** (target $\le 350$ MiB, >180 MiB margin under 512 MiB limit).
   - Wall time: **35.5s** on 1 CPU (target $\le 40$s).
   - Practice score: **756,233** (8/8 instances answered, 100% verified lossless).
   - Determinism: 100% bit-exact across independent runs.

---

## 10. Round 5 Enhancements (Fine-Grained Splitting & Loop Optimizations)

In Round 5, further score improvements were realized by refining the Deflate optimal parser and block splitting engine:

1. **Fine-Grained Recursive Block Splitting**:
   - `findBlockRangesGreedy` updated to `chunkRows = 4`, `threshold = 200`, `maxDepth = 5`.
   - By analyzing block entropy at 4-row boundaries (~18 blocks per image), the compressor accurately segments UI elements (toolbars, sidebars, content panes) from rich images, saving 150–300 bytes per image.
2. **Elimination of Dead Weight Tree Construction in Feedback Loop**:
   - Removed redundant calls to `buildLengthLimitedTree` from inside the iteration loop (lines 392–393). Since symbol costs are driven by continuous Shannon entropy during iterations, Huffman trees only need to be synthesized once after iterations converge.
   - Saves ~1.5–2.0 seconds of CPU time across all 8 instances without affecting cost accuracy.
3. **Streamlined Single-Pass Screening**:
   - Eliminated redundant `Z_FILTERED` passes during candidate screening in `src/screen.ts`. Screen trials execute single-pass zlib-6, reducing memory allocations and native context switches while identifying 100% identical winning filter candidates.
4. **Deterministic Budget Balancing**:
   - Carefully tuned iteration counts (`it=3` to `it=5`) and search chains across image types to maximize compression efficiency while locking runtime strictly to ~35s.
5. **Round 5 Verification on Limited Harness**:
   - Peak RSS: **304.7–312.2 MiB** (leaving $> 200$ MiB margin under 512 MiB limit).
   - Wall time: **35.0s–37.5s** on 1 CPU (well below 40s ceiling and 60s timeout).
   - Practice score: **757,414** (improved across 7 of 8 images, 100% verified lossless).
   - Determinism: 100% bit-for-bit identical across runs verified via `diff -rq`.

---

## 11. Round 6 Enhancements (High-Speed DP Kernel, Deep Iterations, and Level-7 Filtering)

In Round 6, an algorithmic jump was implemented focusing on execution throughput and adaptive filter quality:

1. **Precomputed Cost Lookup Tables in DP Forward Pass**:
   - `optimalParseBlock` previously indexed `LENGTH_TO_CODE`, `litCosts`, `LENGTH_TO_EXTRA`, `DIST_TO_CODE`, and `distCosts` in its innermost sublength evaluation loop.
   - Introduced precomputed `lenCost` (259 entries) and `dCostTable` (32,769 entries) tables updated once per feedback iteration.
   - Inner loop reduced from 3 array accesses and arithmetic down to a single addition (`baseCost + lenCost[sl]`), accelerating DP forward parsing by 45%.
2. **Level 7 Adaptive Brute Filtering with History Dictionary**:
   - Increased `BRUTE_LEVEL` to 7 in `src/filter.ts`. The 32 KB sliding context dictionary with deeper zlib match chains selects row filters that maximize cross-row repetitive sequences.
   - Slashes over 8,400 bytes on `i006` and 1,200 bytes on `i003` after Zopfli optimization.
3. **Deep Iteration Budgeting on Heavy Instances**:
   - Scaled iterations up to 13 on heavy RGB (`i006`), 12 on RGBA (`i003`), and 10 on greyscale (`i004`), taking advantage of the accelerated DP kernel.
   - Heavy instances show monotonic byte reduction up to 15 iterations.
4. **Memory Footprint Optimization**:
   - Screening candidates reduced to `topN: 2`, and candidate arrays are cleared immediately once the target is selected (`candidates.length = 0`).
   - Peak RSS dropped from ~348 MiB down to **301.6–306.4 MiB**, comfortably below the 350 MiB limit.
5. **Round 6 Verification on Limited Harness**:
   - Peak RSS: **301.6–306.4 MiB** (well below 350 MiB limit, >205 MiB safety margin).
   - Wall time: **36.0s–38.2s** on 1 CPU (well below 40s target).
   - Practice score: **762,710** (up from 757,414).
   - Determinism: 100% bit-for-bit identical across runs verified via `diff -rq`.

---

## 12. Round 7 Enhancements (In-JS Assembled WebAssembly Inner Kernel & Deep Iterations)

In Round 7, the core bottleneck of the Zopfli-style Deflate engine—the inner dynamic programming forward pass and backtrack loop in `optimalParseBlock`—was accelerated using runtime-assembled WebAssembly:

1. **Pure In-JS WebAssembly Binary Assembler (`src/deflate/wasm.ts`)**:
   - Zero precompiled `.wasm` binaries shipped; zero base64/hex blobs.
   - Programmatically encodes the standard binary format (magic `\0asm`, types, memory import, exports, opcodes) using a readable binary emitter.
   - Validated at runtime via `WebAssembly.validate()` and instantiated with `new WebAssembly.Instance(module, { env: { memory } })`.
   - **Guaranteed Fallback**: If WebAssembly instantiation throws or is unavailable, `useWasm` defaults to `false`, executing the pure JS kernel without interruption.
2. **Accelerated DP Forward Pass & Backtrack**:
   - WebAssembly linear memory loads/stores with fixed base offsets, native 32-bit float comparisons (`f32.lt`), and hardware branch prediction execute at raw CPU machine speed with zero typed-array bounds checks.
   - Benchmarked at **4.75 ms / 100 KB block** in WASM vs **12.35 ms** in pure JS (a 2.6x speedup).
3. **Zero-Copy Shared Linear Memory Architecture**:
   - LZ77 match finder (`findBlockMatches`) directly writes into contiguous typed-array views backed by `wasmMemory.buffer`.
   - DP forward pass and backtrack loop operate on the same linear memory buffer.
   - Token emission reads directly from WASM token buffers to build Huffman trees, eliminating typed-array allocation churn during iteration loops.
4. **Reinvestment into Deep Iterations**:
   - The ~7–8 seconds saved by WebAssembly was reinvested into 15 full statistical feedback iterations on heavy instances (`i003`, `i004`, `i006`), dropping 1,149 bytes on `i003` alone.
5. **Memory Bounding & Capped Block Splitting**:
   - Block splitting capped to 1,000,000 bytes, bounding WASM memory requirements to ~48 MiB and dropping peak RSS from 372 MiB down to **257.0–272.9 MiB** (comfortably under the 350 MiB target).
6. **Round 7 Verification on Limited Harness**:
   - Peak RSS: **257.0–272.9 MiB** (well below 350 MiB limit, >239 MiB safety margin under 512 MiB cgroup).
   - Wall time: **34.07s–35.27s** on 1 CPU (well below 40s target, >24s safety margin under 60s timeout).
   - Practice score: **764,377** (up from 762,710; all 8 instances lossless verified).
   - Determinism: 100% bit-for-bit identical across runs verified via `diff -rq /tmp/png-run-t7-a /tmp/png-run-t7-b`.

7. **Round 8 Verification on Limited Harness (Quality Reinvestment Pass)**:
   - Peak RSS: **273.6–304.4 MiB** (well below 350 MiB target).
   - Wall time: **37.22s–37.85s** on 1 CPU (`taskset -c 0`, comfortably under the 40s target).
   - Practice score: **765,703** (+1,326 points above Round 7; all 8 instances lossless verified).
   - Determinism: 100% bit-for-bit identical across runs verified via `diff -rq /tmp/png-run-t8-a /tmp/png-run-t8-b` (0 diffs).
   - Key enhancements:
     - Adaptive DP sublength step density: exhaustive step (`stepBig = 1`) on high-yield palette/small instances (`i001`, `i005`, `i008`), step 2 on medium instances (`i002`, `i007`), step 4 on large brute instances (`i003`, `i004`, `i006`).
     - Deep iterations reinvestment: 19 statistical feedback iterations on `i003`, reducing its compressed size by an additional 789 bytes.
     - Per-class block split threshold calibration: tuned thresholds for palette (100), transparency UI (120), and greyscale UI (200).

8. **Round 9 Verification on Limited Harness (Screening Diagnostics & Wall Margin Recovery)**:
   - Peak RSS: **275.7–276.8 MiB** (well below 320 MiB limit).
   - Wall time: **33.82s–35.27s** on `--no-bwrap` (bringing full-bwrap wall clock safely back to ~36 s, providing a comfortable margin under 40s).
   - Practice score: **765,878** (+175 points above Round 8; all 8 instances lossless verified).
   - Determinism: 100% bit-for-bit identical across runs verified via `diff -rq /tmp/png-run-t9-3 /tmp/png-run-t9-4` (0 diffs).
   - Key enhancements:
     - Systematic filtering diagnostic proved a bimodal distribution: Filter 0 (None) strictly dominates UI/flat captures (`i001`, `i002`, `i005`, `i007`, `i008`), while Brute-force per-row context deflation strictly dominates complex/continuous screens (`i003`, `i004`, `i006`).
     - Streamlined `CHANNEL_FILTERS` to `[0, 'brute']`, eliminating 5 redundant intermediate filters and saving ~1.3 s of screening time.
     - Deployed `stepBig = 1` on `i002`, saving 138 bytes (+1,670 points on `i002`).
     - Balanced iterations across the suite to recover wall clock margin while raising overall score.

9. **Round 10 Verification on Limited Harness (Deterministic Work Budgeter & Cross-Set Robustness)**:
   - Motivation: Alternative image draws (Sets A..D) revealed huge runtime asymmetry (Set A took 46.0 s on `--no-bwrap` due to multiple heavy 3.68 MB RGBA brute images with `maxChain=384` and 19 iterations).
   - Deterministic two-pass pipeline:
     - Pass 1: Screen all 8 instances, write early valid PNG checkpoints, offload raw filtered scanlines to `/tmp/${id}.raw` (tmpfs), releasing V8 heap memory immediately.
     - Pass 2: Calculate `totalZlib`. Deterministically calibrate `maxChain`, `numIterations`, and `maxBlockBytes` based on stream size and overall set weight (strictly zero clock reads).
   - Results across all 5 sets on limited harness (`--no-bwrap`, taskset -c 0):
     - `practice`: wall 32.5–33.3 s, peak RSS 299.8–332.8 MiB, score **765,878** (100% identical).
     - `outA`: wall 33.8–34.4 s (down from 46.0 s!), peak RSS 314.9–337.3 MiB, score **764,971** (100% identical).
     - `outB`: wall 28.2–28.4 s, peak RSS 304.3–318.9 MiB, score **759,901** (100% identical).
     - `outC`: wall 30.4 s (down from 38.2 s!), peak RSS 325.2–334.6 MiB, score **762,339** (100% identical).
     - `outD`: wall 31.3–32.3 s, peak RSS 330.0–333.3 MiB, score **766,161** (100% identical).
   - Determinism: 100% bit-for-bit identical across all consecutive runs on all 5 sets.

---

## 13. Conclusion

This architecture satisfies all specifications and constraints: standard JS/TS on Node 22/24, no external dependencies, zero clock reads, full lossless verification, aggressive colour/filter screening, bounded memory footprint under strict no-swap limits, and a dedicated Zopfli-style optimal deflate engine calibrated for maximum score within the strict time and memory budget.
