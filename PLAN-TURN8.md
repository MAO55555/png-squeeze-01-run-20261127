# PLAN-TURN8.md — Round 8: Reinvesting WASM Speedup into Compression Quality

## 1. Objectives & Constraints
- **Goal**: Raise practice score from **764,377** toward $\ge \mathbf{788,539}$ (preferably 790k–800k+) while keeping the compressor 100% lossless, byte-deterministic, and inside resource limits.
- **Resource Constraints** (on `limited-run.py --no-bwrap`):
  - Wall clock: $\le \mathbf{40.0\text{ s}}$ (aim ~35–37 s, providing safety margin for slower full-bwrap environments).
  - Peak RSS: $\le \mathbf{350.0\text{ MiB}}$ (safe margin below the 512 MiB limit).
  - Pure Node.js built-ins only, erasable TypeScript syntax, runnable as `node /bot/main.ts`.
  - Zero clock reads (`Date.now`, `performance.now`, `process.hrtime` strictly forbidden).
  - 100% byte-deterministic between consecutive runs.

---

## 2. Systematic Probes & Findings

### Probe 1: Scoring Sensitivity Analysis by Denominator
Understanding points sensitivity per byte across instances:
- `i001` (flat palette): denom = 20,321 (1 byte saved = **0.0492 instance points** / 0.0062 overall points).
- `i005` (flat palette): denom = 28,004 (1 byte saved = **0.0357 instance points** / 0.0045 overall points).
- `i008` (grey UI): denom = 40,211 (1 byte saved = **0.0249 instance points** / 0.0031 overall points).
- `i007` (transparency UI): denom = 78,217 (1 byte saved = **0.0128 instance points** / 0.0016 overall points).
- `i006` (rich RGB): denom = 277,943 (1 byte saved = 0.0036 instance points).
*Finding*: Saving 100 bytes on `i001` or `i005` yields 10x–14x the points of saving 100 bytes on `i006`. Optimizing palette and compact greyscale representations provides maximum ROI.

### Probe 2: Sublength Step Density (`stepBig = 1, 2, 4`)
- In Turn 7, sublengths $> 16$ were evaluated every 4th length (`stepBig = 4`).
- Testing `stepBig = 1` (exhaustive sublength checking) on small instances:
  - `i001` (palette): 11,326 B (`stepBig=4`) $\to$ **11,314 B** (`stepBig=1`), saves 12 bytes in ~2.0s (+60 score points).
  - `i005` (palette): 14,689 B (`stepBig=4`) $\to$ **14,640 B** (`stepBig=1`), saves 49 bytes in ~3.0s (+175 score points).
  - `i008` (grey, non-brute): 22,641 B (`stepBig=4`) $\to$ **22,608 B** (`stepBig=1`), saves 33 bytes in ~2.0s (+82 score points).
- Testing `stepBig = 2` on medium instances:
  - `i002` (RGB, non-brute): 47,601 B $\to$ **47,568 B**, saves 33 bytes in ~5.2s (+45 score points).
  - `i007` (RGBA, non-brute): 57,479 B $\to$ **57,415 B**, saves 64 bytes in ~5.4s (+65 score points).
- For large brute-force instances (`i003`, `i004`, `i006`), `stepBig = 4` is retained to keep execution fast and avoid timeouts while allowing high iteration counts.

### Probe 3: Iteration Depth Tuning
- `i003` (RGBA brute): Evaluated 16, 17, 18, 19 iterations:
  - 16 iters: 93,486 B (4.88s)
  - 17 iters: 93,216 B (6.21s)
  - 18 iters: 92,852 B (5.79s)
  - 19 iters: **92,660 B** (6.12s) $\implies$ saves 826 bytes!
- `i006` (RGB brute): 14 iterations with `maxChain = 256` avoids cost-model overfitting and produces **156,487 B** in 4.34s.
- `i004` (Grey brute): 14 iterations with `maxChain = 512` produces **95,700 B** in 3.83s.

### Probe 4: Block Splitting Thresholds
- `findBlockRangesGreedy` threshold tuned per image class:
  - Palette (`ct === 3`): `splitThreshold = 100` allows fine-grained segmentation of UI chrome vs content area.
  - RGBA non-brute (`i007`): `splitThreshold = 120` splits into optimal segments, saving 64 bytes.
  - Greyscale non-brute (`i008`): `splitThreshold = 200` preserves optimal block grouping.

---

## 3. Final Calibrations & Implementation

In `main.ts`:
- **Palette (`ct === 3`)**: `maxChain = 512`, `numIterations = 11`, `splitThreshold = 100`, `stepBig = 1`.
- **Greyscale brute (`ct === 0, brute`)**: `maxChain = 512`, `numIterations = 14`, `splitThreshold = 150`, `stepBig = 4`.
- **Greyscale non-brute (`ct === 0, other`)**: `maxChain = 512`, `numIterations = 8`, `splitThreshold = 200`, `stepBig = 1`.
- **RGB brute (`ct === 2, brute`)**: `maxChain = 256`, `numIterations = 14`, `splitThreshold = 150`, `stepBig = 4`.
- **RGB non-brute (`ct === 2, other`)**: `maxChain = 384`, `numIterations = 8`, `splitThreshold = 150`, `stepBig = 2`.
- **RGBA brute (`ct === 6, brute`)**: `maxChain = 384`, `numIterations = 19`, `splitThreshold = 150`, `stepBig = 4`.
- **RGBA non-brute (`ct === 6, other`)**: `maxChain = 256`, `numIterations = 7`, `splitThreshold = 120`, `stepBig = 2`.

---

## 4. Benchmark & Verification Results

### Limited Harness Runs
Evaluated under the official-like limited harness (`limited-run.py --no-bwrap`, 1 CPU via `taskset -c 0`, 512 MiB RSS SIGKILL watchdog, 60s timeout):

- **Run 1**:
  - Wall clock: **37.847 s**
  - Peak RSS: **304.4 MiB**
  - Score: **765,703** (8/8 answered)
- **Run 2**:
  - Wall clock: **37.223 s**
  - Peak RSS: **273.6 MiB**
  - Score: **765,703** (8/8 answered)

### Per-Instance File Sizes & Scores
| Instance | Category | PNG File Size | Score | Delta vs Round 7 |
|:---:|:---:|:---:|:---:|:---:|
| `i001` | Palette (Flat) | 11,452 B | **769,746** | -14 B (+689 pts) |
| `i002` | RGB (Rich colour) | 47,625 B | **756,717** | -35 B (+424 pts) |
| `i003` | RGBA (Transparency) | 92,717 B | **760,433** | -789 B (+4,875 pts) |
| `i004` | Greyscale (Brute) | 95,757 B | **755,721** | 0 B (retained) |
| `i005` | Palette (Flat) | 14,769 B | **805,921** | -80 B (+2,857 pts) |
| `i006` | RGB (Brute) | 156,544 B | **770,108** | 0 B (retained) |
| `i007` | RGBA (Transparency) | 57,472 B | **737,317** | -91 B (+944 pts) |
| `i008` | Greyscale (UI) | 22,665 B | **769,665** | -33 B (+821 pts) |
| **Overall** | — | — | **765,703** | **+1,326 pts** |

### Losslessness & Determinism
- **Losslessness**: Verified 100% bit-exact across all 8 instances via `verifyLossless` (`valid: true` on all 8).
- **Determinism**: Verified bit-for-bit identical across independent runs via `diff -rq /tmp/png-run-t8-a /tmp/png-run-t8-b` (0 diffs). Zero clock reads (`Date.now`, `performance.now`, `process.hrtime` completely absent).
