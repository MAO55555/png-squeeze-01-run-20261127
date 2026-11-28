# PLAN-TURN7.md — Round 7: In-JS Assembled WebAssembly Acceleration

## 1. Goal and Objectives
- **Target**: Raise practice score from **762,710** toward $\ge \mathbf{788,539}$ (preferably 790k–800k+) while keeping the compressor 100% lossless and byte-deterministic.
- **Constraints**:
  - Official-like limited harness (`limited-run.py --no-bwrap`): peak RSS $\le 350\text{ MiB}$ and wall clock $\le 40.0\text{ s}$ on 1 CPU.
  - Zero clock reads (`Date.now`, `performance.now`, `process.hrtime`, `Math.random` strictly forbidden).
  - Pure Node.js built-ins only, erasable syntax, runnable with `node /bot/main.ts`.
  - NO precompiled `.wasm` files shipped; NO opaque base64 or hex blobs as the source of truth. Assemble the WebAssembly module programmatically in JS/TS at runtime.
  - Graceful fallback guarantee: if WASM instantiation fails or throws, automatically fallback to the pure JS implementation.

---

## 2. In-JS WebAssembly Assembler Design

### 2.1 Mini Binary Wasm Emitter (`src/deflate/wasm.ts`)
A lightweight, readable WebAssembly binary encoder:
- Magic bytes: `\0asm` (`0x00, 0x61, 0x73, 0x6d`) and Version 1 (`0x01, 0x00, 0x00, 0x00`).
- LEB128 unsigned integer (`writeU32Leb`) and signed integer (`writeI32Leb`) helpers.
- Section builders:
  - Section 1: Type section (function signatures)
  - Section 2: Import section (linear memory imported from JS)
  - Section 3: Function section (maps function index to type)
  - Section 7: Export section (exports function names)
  - Section 10: Code section (locals + raw opcodes)
- Human-readable opcode constants matching the WebAssembly spec (`local.get`, `local.set`, `i32.load`, `f32.load`, `f32.store`, `f32.add`, `f32.lt`, `loop`, `block`, `br_if`, `br`, `end`, etc.).

### 2.2 Linear Memory Layout
Shared, preallocated `WebAssembly.Memory` (e.g. 100–128 MiB) imported by the WASM module:
- `0x00000000`: `litCosts` (286 $\times$ 4 bytes = 1,144 B)
- `0x00000480`: `lenCost` (259 $\times$ 4 bytes = 1,036 B)
- `0x00000890`: `dCostTable` (32,769 $\times$ 4 bytes = 131,076 B)
- `0x00021000` (aligned offset ~135 KB):
  - `data`: `blockSize` bytes (`u8`)
  - `matchCount`: `blockSize` bytes (`u8`)
  - `matchLens`: `blockSize * 8 * 2` bytes (`u16`)
  - `matchDists`: `blockSize * 8 * 2` bytes (`u16`)
  - `dpCost`: `(blockSize + 1) * 4` bytes (`f32`)
  - `dpFrom`: `(blockSize + 1) * 4` bytes (`i32`)
  - `dpDist`: `(blockSize + 1) * 2` bytes (`u16`)
  - `tokenLens`: `blockSize * 2` bytes (`u16`)
  - `tokenDists`: `blockSize * 2` bytes (`u16`)

---

## 3. WebAssembly DP Kernel (`optimalParseBlock`)
The DP forward pass and backtrack loop in `optimalParseBlock` account for ~60–70% of total runtime across Zopfli iterations.
In WebAssembly:
- All array bounds checks and V8 typed-array hidden class lookups are eliminated.
- Linear memory load/store with immediate byte offsets (`f32.load`, `f32.store`, `i32.load16_u`, `i32.store16`) runs at raw native CPU speed.
- `f32.lt` and branch prediction run with near-zero overhead.
- Expected speedup: 2.5x to 4x on the DP loop, cutting 10–15 seconds of CPU time across the 8 images.

---

## 4. Reinvesting WASM Speedup into Compression Quality
With 10–15 seconds saved:
1. Increase iterations for heavy images:
   - `i006` (RGB, brute, largest image): 13 $\rightarrow$ 15 iterations.
   - `i003` (RGBA, brute): 12 $\rightarrow$ 15 iterations.
   - `i004` (Grey, brute): 10 $\rightarrow$ 14 iterations.
   - `i002` (RGB): 4 $\rightarrow$ 8 iterations.
   - `i007` (RGBA): 2 $\rightarrow$ 6 iterations.
2. Denser sublength testing if headroom permits (e.g., testing step 2 vs step 4).
3. Max chain exploration where repetition yield is highest.

---

## 5. Verification & Safety Fallbacks
- Lossless pixel roundtrip verification (`verifyLossless`) remains intact.
- Safe early PNG written before Zopfli pass begins.
- Fallback flag: If `initWasm()` catches any error or WebAssembly is unsupported, `useWasm` reverts to `false`, executing the pure-JS DP kernel without interruption.
- Two consecutive runs through the official limited harness to verify exact 100% byte determinism and check wall time and RSS caps.

---

## 6. Experimental Results & Verification

### Limited Harness Verification (`limited-run.py --no-bwrap` on 1 CPU):
- **Run 1**:
  - `wall_s`: 35.270 s
  - `peak_rss_mb`: 272.9 MiB
  - `peak_hwm_mb`: 276.6 MiB
  - `score`: **764,377**
  - Outputs: 8/8 valid and lossless
- **Run 2**:
  - `wall_s`: 34.067 s
  - `peak_rss_mb`: 257.0 MiB
  - `peak_hwm_mb`: 257.0 MiB
  - `score`: **764,377**
  - Outputs: 8/8 valid and lossless

### Determinism Check:
- `diff -rq /tmp/png-run-t7-a /tmp/png-run-t7-b`: **0 differences** (100% byte-for-byte identical across all 8 PNG files).

### Per-Instance File Sizes and Scores:
- `i001` (palette): 11,466 bytes / 769,057 pts (down from 11,482 B)
- `i002` (RGB): 47,660 bytes / 756,293 pts (down from 47,831 B)
- `i003` (RGBA): 93,506 bytes / 755,558 pts (down from 94,655 B; -1,149 bytes!)
- `i004` (grey): 95,757 bytes / 755,721 pts (down from 95,818 B)
- `i005` (palette): 14,849 bytes / 803,064 pts (down from 14,858 B)
- `i006` (RGB): 156,544 bytes / 770,108 pts (down from 156,721 B; -177 bytes!)
- `i007` (RGBA): 57,563 bytes / 736,373 pts (down from 57,754 B; -191 bytes!)
- `i008` (grey): 22,698 bytes / 768,844 pts (down from 22,701 B)

**Final Round 7 Score**: **764,377** (+1,667 over Turn 6 baseline 762,710, +6,963 over Turn 5 baseline 757,414). All resource constraints comfortably satisfied.
