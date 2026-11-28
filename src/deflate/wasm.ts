// Runtime WebAssembly binary assembler and accelerated inner kernels.
// Generates standard WebAssembly bytecode at runtime with zero precompiled binaries or base64 blobs.

export const LIT_COSTS_PTR = 0;
export const LEN_COST_PTR = 2048;
export const D_COST_PTR = 4096;
export const BLOCK_BASE = 147456;

// Local variable indices for optimalParseBlock:
// Params:
const P_BLOCK_SIZE = 0;
const P_STEP_BIG = 1;

// i32 Locals:
const L_PTR_DATA = 2;
const L_PTR_MATCH_COUNT = 3;
const L_PTR_MATCH_LENS = 4;
const L_PTR_MATCH_DISTS = 5;
const L_PTR_DP_COST = 6;
const L_PTR_DP_FROM = 7;
const L_PTR_DP_DIST = 8;
const L_PTR_TOKEN_LENS = 9;
const L_PTR_TOKEN_DISTS = 10;
const L_I = 11;
const L_REL_POS = 12;
const L_LIT = 13;
const L_COUNT = 14;
const L_BASE = 15;
const L_PREV_L = 16;
const L_M = 17;
const L_ML = 18;
const L_MD = 19;
const L_MAX_DIRECT = 20;
const L_SL = 21;
const L_SL_LIMIT_A = 22;
const L_CURR = 23;
const L_TOK_COUNT = 24;
const L_PREV = 25;
const L_DIST = 26;
const L_REV_I = 27;
const L_REV_J = 28;
const L_TMP_L = 29;
const L_TMP_D = 30;

// f32 Locals:
const L_C = 31;
const L_NEXT_LIT_COST = 32;
const L_BASE_COST = 33;
const L_S_COST = 34;

class ByteEmitter {
  public bytes: number[] = [];

  u8(b: number): void {
    this.bytes.push(b & 0xff);
  }

  u32(val: number): void {
    let v = val >>> 0;
    do {
      let b = v & 0x7f;
      v >>>= 7;
      if (v !== 0) b |= 0x80;
      this.bytes.push(b);
    } while (v !== 0);
  }

  i32(val: number): void {
    let v = val | 0;
    let more = true;
    while (more) {
      let b = v & 0x7f;
      v >>= 7;
      if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
        more = false;
      } else {
        b |= 0x80;
      }
      this.bytes.push(b);
    }
  }

  vec(items: number[]): void {
    this.u32(items.length);
    for (let i = 0; i < items.length; i++) this.bytes.push(items[i]);
  }

  section(id: number, payload: number[]): void {
    this.u8(id);
    this.u32(payload.length);
    for (let i = 0; i < payload.length; i++) this.bytes.push(payload[i]);
  }

  // Opcodes & Instructions
  get(idx: number): void { this.u8(0x20); this.u32(idx); }
  set(idx: number): void { this.u8(0x21); this.u32(idx); }
  tee(idx: number): void { this.u8(0x22); this.u32(idx); }

  i32Const(val: number): void { this.u8(0x41); this.i32(val); }
  f32Zero(): void { this.bytes.push(0x43, 0x00, 0x00, 0x00, 0x00); }
  f32Inf(): void { this.bytes.push(0x43, 0x00, 0x00, 0x80, 0x7f); }

  i32Load(align = 2, offset = 0): void { this.u8(0x28); this.u32(align); this.u32(offset); }
  f32Load(align = 2, offset = 0): void { this.u8(0x2a); this.u32(align); this.u32(offset); }
  i32Load8U(align = 0, offset = 0): void { this.u8(0x2d); this.u32(align); this.u32(offset); }
  i32Load16U(align = 1, offset = 0): void { this.u8(0x2f); this.u32(align); this.u32(offset); }

  i32Store(align = 2, offset = 0): void { this.u8(0x36); this.u32(align); this.u32(offset); }
  f32Store(align = 2, offset = 0): void { this.u8(0x38); this.u32(align); this.u32(offset); }
  i32Store16(align = 1, offset = 0): void { this.u8(0x3b); this.u32(align); this.u32(offset); }

  i32Add(): void { this.u8(0x6a); }
  i32Sub(): void { this.u8(0x6b); }
  i32Mul(): void { this.u8(0x6c); }
  i32Shl(): void { this.u8(0x74); }
  i32ShrU(): void { this.u8(0x76); }
  i32And(): void { this.u8(0x71); }

  i32LtS(): void { this.u8(0x48); }
  i32LtU(): void { this.u8(0x49); }
  i32GtS(): void { this.u8(0x4a); }
  i32GtU(): void { this.u8(0x4b); }
  i32LeS(): void { this.u8(0x4c); }
  i32LeU(): void { this.u8(0x4d); }
  i32GeS(): void { this.u8(0x4e); }
  i32GeU(): void { this.u8(0x4f); }
  i32Eq(): void { this.u8(0x46); }
  i32Ne(): void { this.u8(0x47); }
  i32Eqz(): void { this.u8(0x45); }

  f32Lt(): void { this.u8(0x5d); }
  f32Eq(): void { this.u8(0x5b); }
  f32Ge(): void { this.u8(0x5e); }
  f32Add(): void { this.u8(0x92); }

  block(): void { this.bytes.push(0x02, 0x40); }
  loop(): void { this.bytes.push(0x03, 0x40); }
  ifBlock(): void { this.bytes.push(0x04, 0x40); }
  br(depth: number): void { this.u8(0x0c); this.u32(depth); }
  brIf(depth: number): void { this.u8(0x0d); this.u32(depth); }
  end(): void { this.u8(0x0b); }
  ret(): void { this.u8(0x0f); }
}

export function buildOptimalParseWasm(): Uint8Array {
  const root = new ByteEmitter();
  // WASM header: \0asm, version 1
  root.bytes.push(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00);

  // 1. Type Section: (i32, i32) -> i32
  const typeSec = new ByteEmitter();
  typeSec.u32(1); // 1 type
  typeSec.u8(0x60); // func
  typeSec.u32(2); // 2 params
  typeSec.bytes.push(0x7f, 0x7f); // (blockSize: i32, stepBig: i32)
  typeSec.u32(1); // 1 result
  typeSec.u8(0x7f); // result i32 (tokenCount)
  root.section(1, typeSec.bytes);

  // 2. Import Section: env.memory (min 1 page)
  const impSec = new ByteEmitter();
  impSec.u32(1); // 1 import
  // module "env"
  impSec.u32(3); impSec.bytes.push(0x65, 0x6e, 0x76);
  // field "memory"
  impSec.u32(6); impSec.bytes.push(0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79);
  impSec.u8(0x02); // memory import
  impSec.u8(0x00); // flags: min only
  impSec.u32(1); // min 1 page
  root.section(2, impSec.bytes);

  // 3. Function Section: func 0 has type 0
  const funcSec = new ByteEmitter();
  funcSec.u32(1);
  funcSec.u32(0);
  root.section(3, funcSec.bytes);

  // 7. Export Section: "optimalParse" -> func 0
  const expSec = new ByteEmitter();
  expSec.u32(1);
  const name = 'optimalParse';
  expSec.u32(name.length);
  for (let i = 0; i < name.length; i++) expSec.u8(name.charCodeAt(i));
  expSec.u8(0x00); // export kind func
  expSec.u32(0); // func index 0
  root.section(7, expSec.bytes);

  // 10. Code Section
  const codeSec = new ByteEmitter();
  codeSec.u32(1); // 1 func body

  const b = new ByteEmitter();
  // Locals: 29 i32s (indices 2..30), 4 f32s (indices 31..34)
  b.u32(2); // 2 local type groups
  b.u32(29); b.u8(0x7f); // 29 of type i32
  b.u32(4);  b.u8(0x7d); // 4 of type f32

  // --- Compute Pointer Offsets ---
  // L_PTR_DATA = BLOCK_BASE
  b.i32Const(BLOCK_BASE);
  b.set(L_PTR_DATA);

  // L_PTR_MATCH_COUNT = L_PTR_DATA + blockSize
  b.get(L_PTR_DATA);
  b.get(P_BLOCK_SIZE);
  b.i32Add();
  b.set(L_PTR_MATCH_COUNT);

  // L_PTR_MATCH_LENS = (L_PTR_MATCH_COUNT + blockSize + 3) & ~3
  b.get(L_PTR_MATCH_COUNT);
  b.get(P_BLOCK_SIZE);
  b.i32Add();
  b.i32Const(3);
  b.i32Add();
  b.i32Const(~3);
  b.i32And();
  b.set(L_PTR_MATCH_LENS);

  // L_PTR_MATCH_DISTS = L_PTR_MATCH_LENS + (blockSize << 4)
  b.get(L_PTR_MATCH_LENS);
  b.get(P_BLOCK_SIZE);
  b.i32Const(4);
  b.i32Shl();
  b.i32Add();
  b.set(L_PTR_MATCH_DISTS);

  // L_PTR_DP_COST = L_PTR_MATCH_DISTS + (blockSize << 4)
  b.get(L_PTR_MATCH_DISTS);
  b.get(P_BLOCK_SIZE);
  b.i32Const(4);
  b.i32Shl();
  b.i32Add();
  b.set(L_PTR_DP_COST);

  // L_PTR_DP_FROM = L_PTR_DP_COST + ((blockSize + 1) << 2)
  b.get(L_PTR_DP_COST);
  b.get(P_BLOCK_SIZE);
  b.i32Const(1);
  b.i32Add();
  b.i32Const(2);
  b.i32Shl();
  b.i32Add();
  b.set(L_PTR_DP_FROM);

  // L_PTR_DP_DIST = L_PTR_DP_FROM + ((blockSize + 1) << 2)
  b.get(L_PTR_DP_FROM);
  b.get(P_BLOCK_SIZE);
  b.i32Const(1);
  b.i32Add();
  b.i32Const(2);
  b.i32Shl();
  b.i32Add();
  b.set(L_PTR_DP_DIST);

  // L_PTR_TOKEN_LENS = (L_PTR_DP_DIST + ((blockSize + 1) << 1) + 3) & ~3
  b.get(L_PTR_DP_DIST);
  b.get(P_BLOCK_SIZE);
  b.i32Const(1);
  b.i32Add();
  b.i32Const(1);
  b.i32Shl();
  b.i32Add();
  b.i32Const(3);
  b.i32Add();
  b.i32Const(~3);
  b.i32And();
  b.set(L_PTR_TOKEN_LENS);

  // L_PTR_TOKEN_DISTS = L_PTR_TOKEN_LENS + (blockSize << 1)
  b.get(L_PTR_TOKEN_LENS);
  b.get(P_BLOCK_SIZE);
  b.i32Const(1);
  b.i32Shl();
  b.i32Add();
  b.set(L_PTR_TOKEN_DISTS);

  // --- Initialize DP Buffers ---
  // i = 0
  b.i32Const(0);
  b.set(L_I);

  b.loop(); // $loop_init
    // dpCost[i] = +inf
    b.get(L_PTR_DP_COST);
    b.get(L_I);
    b.i32Const(2);
    b.i32Shl();
    b.i32Add();
    b.f32Inf();
    b.f32Store(2, 0);

    // dpFrom[i] = -1
    b.get(L_PTR_DP_FROM);
    b.get(L_I);
    b.i32Const(2);
    b.i32Shl();
    b.i32Add();
    b.i32Const(-1);
    b.i32Store(2, 0);

    // dpDist[i] = 0
    b.get(L_PTR_DP_DIST);
    b.get(L_I);
    b.i32Const(1);
    b.i32Shl();
    b.i32Add();
    b.i32Const(0);
    b.i32Store16(1, 0);

    // i++
    b.get(L_I);
    b.i32Const(1);
    b.i32Add();
    b.set(L_I);

    // br_if (i <= blockSize)
    b.get(L_I);
    b.get(P_BLOCK_SIZE);
    b.i32LeU();
    b.brIf(0);
  b.end(); // $loop_init

  // dpCost[0] = 0.0f
  b.get(L_PTR_DP_COST);
  b.f32Zero();
  b.f32Store(2, 0);

  // --- Main DP Forward Pass ---
  // relPos = 0
  b.i32Const(0);
  b.set(L_REL_POS);

  b.block(); // $break_dp (depth 1 inside loop)
  b.loop();  // $loop_dp (depth 0)
    // br_if $break_dp (relPos >= blockSize)
    b.get(L_REL_POS);
    b.get(P_BLOCK_SIZE);
    b.i32GeU();
    b.brIf(1);

    // c = dpCost[relPos]
    b.get(L_PTR_DP_COST);
    b.get(L_REL_POS);
    b.i32Const(2);
    b.i32Shl();
    b.i32Add();
    b.f32Load(2, 0);
    b.set(L_C);

    // if (c == +inf) continue
    b.get(L_C);
    b.f32Inf();
    b.f32Eq();
    b.ifBlock();
      b.get(L_REL_POS);
      b.i32Const(1);
      b.i32Add();
      b.set(L_REL_POS);
      b.br(1); // continue $loop_dp
    b.end();

    // 1. Literal Transition
    // lit = data[relPos]
    b.get(L_PTR_DATA);
    b.get(L_REL_POS);
    b.i32Add();
    b.i32Load8U(0, 0);
    b.set(L_LIT);

    // nextLitCost = c + litCosts[lit]
    b.get(L_C);
    b.i32Const(LIT_COSTS_PTR);
    b.get(L_LIT);
    b.i32Const(2);
    b.i32Shl();
    b.i32Add();
    b.f32Load(2, 0);
    b.f32Add();
    b.set(L_NEXT_LIT_COST);

    // if (nextLitCost < dpCost[relPos + 1])
    b.get(L_NEXT_LIT_COST);
    b.get(L_PTR_DP_COST);
    b.get(L_REL_POS);
    b.i32Const(1);
    b.i32Add();
    b.i32Const(2);
    b.i32Shl();
    b.i32Add();
    b.f32Load(2, 0);
    b.f32Lt();
    b.ifBlock();
      // dpCost[relPos + 1] = nextLitCost
      b.get(L_PTR_DP_COST);
      b.get(L_REL_POS);
      b.i32Const(1);
      b.i32Add();
      b.i32Const(2);
      b.i32Shl();
      b.i32Add();
      b.get(L_NEXT_LIT_COST);
      b.f32Store(2, 0);

      // dpFrom[relPos + 1] = relPos
      b.get(L_PTR_DP_FROM);
      b.get(L_REL_POS);
      b.i32Const(1);
      b.i32Add();
      b.i32Const(2);
      b.i32Shl();
      b.i32Add();
      b.get(L_REL_POS);
      b.i32Store(2, 0);

      // dpDist[relPos + 1] = 0
      b.get(L_PTR_DP_DIST);
      b.get(L_REL_POS);
      b.i32Const(1);
      b.i32Add();
      b.i32Const(1);
      b.i32Shl();
      b.i32Add();
      b.i32Const(0);
      b.i32Store16(1, 0);
    b.end();

    // 2. Match Transitions
    // count = matchCount[relPos]
    b.get(L_PTR_MATCH_COUNT);
    b.get(L_REL_POS);
    b.i32Add();
    b.i32Load8U(0, 0);
    b.set(L_COUNT);

    b.get(L_COUNT);
    b.i32Const(0);
    b.i32GtU();
    b.ifBlock();
      // base = relPos << 3
      b.get(L_REL_POS);
      b.i32Const(3);
      b.i32Shl();
      b.set(L_BASE);

      // prevL = 2
      b.i32Const(2);
      b.set(L_PREV_L);

      // m = 0
      b.i32Const(0);
      b.set(L_M);

      b.block(); // $break_m
      b.loop();  // $loop_m
        b.get(L_M);
        b.get(L_COUNT);
        b.i32GeU();
        b.brIf(1); // break $break_m

        // ml = matchLens[base + m]
        b.get(L_PTR_MATCH_LENS);
        b.get(L_BASE);
        b.get(L_M);
        b.i32Add();
        b.i32Const(1);
        b.i32Shl();
        b.i32Add();
        b.i32Load16U(1, 0);
        b.set(L_ML);

        // if (relPos + ml > blockSize) ml = blockSize - relPos
        b.get(L_REL_POS);
        b.get(L_ML);
        b.i32Add();
        b.get(P_BLOCK_SIZE);
        b.i32GtU();
        b.ifBlock();
          b.get(P_BLOCK_SIZE);
          b.get(L_REL_POS);
          b.i32Sub();
          b.set(L_ML);
        b.end();

        // if (ml >= 3)
        b.get(L_ML);
        b.i32Const(3);
        b.i32GeS();
        b.ifBlock();
          // md = matchDists[base + m]
          b.get(L_PTR_MATCH_DISTS);
          b.get(L_BASE);
          b.get(L_M);
          b.i32Add();
          b.i32Const(1);
          b.i32Shl();
          b.i32Add();
          b.i32Load16U(1, 0);
          b.set(L_MD);

          // baseCost = c + dCostTable[md]
          b.get(L_C);
          b.i32Const(D_COST_PTR);
          b.get(L_MD);
          b.i32Const(2);
          b.i32Shl();
          b.i32Add();
          b.f32Load(2, 0);
          b.f32Add();
          b.set(L_BASE_COST);

          // sl = max(3, prevL + 1)
          b.get(L_PREV_L);
          b.i32Const(1);
          b.i32Add();
          b.set(L_SL);
          b.get(L_SL);
          b.i32Const(3);
          b.i32LtS();
          b.ifBlock();
            b.i32Const(3);
            b.set(L_SL);
          b.end();

          // maxDirect = min(16, ml)
          b.i32Const(16);
          b.set(L_MAX_DIRECT);
          b.get(L_ML);
          b.i32Const(16);
          b.i32LtS();
          b.ifBlock();
            b.get(L_ML);
            b.set(L_MAX_DIRECT);
          b.end();

          // Loop 1: sl up to maxDirect
          b.block(); // $break_sl1
          b.loop();  // $loop_sl1
            b.get(L_SL);
            b.get(L_MAX_DIRECT);
            b.i32GtS();
            b.brIf(1);

            // sCost = baseCost + lenCost[sl]
            b.get(L_BASE_COST);
            b.i32Const(LEN_COST_PTR);
            b.get(L_SL);
            b.i32Const(2);
            b.i32Shl();
            b.i32Add();
            b.f32Load(2, 0);
            b.f32Add();
            b.set(L_S_COST);

            // if (sCost < dpCost[relPos + sl])
            b.get(L_S_COST);
            b.get(L_PTR_DP_COST);
            b.get(L_REL_POS);
            b.get(L_SL);
            b.i32Add();
            b.i32Const(2);
            b.i32Shl();
            b.i32Add();
            b.f32Load(2, 0);
            b.f32Lt();
            b.ifBlock();
              // dpCost[relPos + sl] = sCost
              b.get(L_PTR_DP_COST);
              b.get(L_REL_POS);
              b.get(L_SL);
              b.i32Add();
              b.i32Const(2);
              b.i32Shl();
              b.i32Add();
              b.get(L_S_COST);
              b.f32Store(2, 0);

              // dpFrom[relPos + sl] = relPos
              b.get(L_PTR_DP_FROM);
              b.get(L_REL_POS);
              b.get(L_SL);
              b.i32Add();
              b.i32Const(2);
              b.i32Shl();
              b.i32Add();
              b.get(L_REL_POS);
              b.i32Store(2, 0);

              // dpDist[relPos + sl] = md
              b.get(L_PTR_DP_DIST);
              b.get(L_REL_POS);
              b.get(L_SL);
              b.i32Add();
              b.i32Const(1);
              b.i32Shl();
              b.i32Add();
              b.get(L_MD);
              b.i32Store16(1, 0);
            b.end();

            // sl++
            b.get(L_SL);
            b.i32Const(1);
            b.i32Add();
            b.set(L_SL);
            b.br(0); // repeat $loop_sl1
          b.end(); // $loop_sl1
          b.end(); // $break_sl1

          // Above 16
          b.get(L_ML);
          b.i32Const(16);
          b.i32GtS();
          b.ifBlock();
            // sl = max(17, prevL + 1)
            b.get(L_PREV_L);
            b.i32Const(1);
            b.i32Add();
            b.set(L_SL);
            b.get(L_SL);
            b.i32Const(17);
            b.i32LtS();
            b.ifBlock();
              b.i32Const(17);
              b.set(L_SL);
            b.end();

            // slLimitA = ml - 2
            b.get(L_ML);
            b.i32Const(2);
            b.i32Sub();
            b.set(L_SL_LIMIT_A);

            // Loop 2: sl < ml - 2, stepBig
            b.block(); // $break_sl2
            b.loop();  // $loop_sl2
              b.get(L_SL);
              b.get(L_SL_LIMIT_A);
              b.i32GeS();
              b.brIf(1);

              // sCost = baseCost + lenCost[sl]
              b.get(L_BASE_COST);
              b.i32Const(LEN_COST_PTR);
              b.get(L_SL);
              b.i32Const(2);
              b.i32Shl();
              b.i32Add();
              b.f32Load(2, 0);
              b.f32Add();
              b.set(L_S_COST);

              // if (sCost < dpCost[relPos + sl])
              b.get(L_S_COST);
              b.get(L_PTR_DP_COST);
              b.get(L_REL_POS);
              b.get(L_SL);
              b.i32Add();
              b.i32Const(2);
              b.i32Shl();
              b.i32Add();
              b.f32Load(2, 0);
              b.f32Lt();
              b.ifBlock();
                b.get(L_PTR_DP_COST);
                b.get(L_REL_POS);
                b.get(L_SL);
                b.i32Add();
                b.i32Const(2);
                b.i32Shl();
                b.i32Add();
                b.get(L_S_COST);
                b.f32Store(2, 0);

                b.get(L_PTR_DP_FROM);
                b.get(L_REL_POS);
                b.get(L_SL);
                b.i32Add();
                b.i32Const(2);
                b.i32Shl();
                b.i32Add();
                b.get(L_REL_POS);
                b.i32Store(2, 0);

                b.get(L_PTR_DP_DIST);
                b.get(L_REL_POS);
                b.get(L_SL);
                b.i32Add();
                b.i32Const(1);
                b.i32Shl();
                b.i32Add();
                b.get(L_MD);
                b.i32Store16(1, 0);
              b.end();

              // sl += stepBig
              b.get(L_SL);
              b.get(P_STEP_BIG);
              b.i32Add();
              b.set(L_SL);
              b.br(0); // repeat $loop_sl2
            b.end(); // $loop_sl2
            b.end(); // $break_sl2

            // Loop 3: sl from max(17, ml - 2) to ml
            b.get(L_ML);
            b.i32Const(2);
            b.i32Sub();
            b.set(L_SL);
            b.get(L_SL);
            b.i32Const(17);
            b.i32LtS();
            b.ifBlock();
              b.i32Const(17);
              b.set(L_SL);
            b.end();

            b.block(); // $break_sl3
            b.loop();  // $loop_sl3
              b.get(L_SL);
              b.get(L_ML);
              b.i32GtS();
              b.brIf(1);

              // sCost = baseCost + lenCost[sl]
              b.get(L_BASE_COST);
              b.i32Const(LEN_COST_PTR);
              b.get(L_SL);
              b.i32Const(2);
              b.i32Shl();
              b.i32Add();
              b.f32Load(2, 0);
              b.f32Add();
              b.set(L_S_COST);

              // if (sCost < dpCost[relPos + sl])
              b.get(L_S_COST);
              b.get(L_PTR_DP_COST);
              b.get(L_REL_POS);
              b.get(L_SL);
              b.i32Add();
              b.i32Const(2);
              b.i32Shl();
              b.i32Add();
              b.f32Load(2, 0);
              b.f32Lt();
              b.ifBlock();
                b.get(L_PTR_DP_COST);
                b.get(L_REL_POS);
                b.get(L_SL);
                b.i32Add();
                b.i32Const(2);
                b.i32Shl();
                b.i32Add();
                b.get(L_S_COST);
                b.f32Store(2, 0);

                b.get(L_PTR_DP_FROM);
                b.get(L_REL_POS);
                b.get(L_SL);
                b.i32Add();
                b.i32Const(2);
                b.i32Shl();
                b.i32Add();
                b.get(L_REL_POS);
                b.i32Store(2, 0);

                b.get(L_PTR_DP_DIST);
                b.get(L_REL_POS);
                b.get(L_SL);
                b.i32Add();
                b.i32Const(1);
                b.i32Shl();
                b.i32Add();
                b.get(L_MD);
                b.i32Store16(1, 0);
              b.end();

              // sl++
              b.get(L_SL);
              b.i32Const(1);
              b.i32Add();
              b.set(L_SL);
              b.br(0); // repeat $loop_sl3
            b.end(); // $loop_sl3
            b.end(); // $break_sl3
          b.end(); // Above 16

          // prevL = ml
          b.get(L_ML);
          b.set(L_PREV_L);
        b.end(); // if (ml >= 3)

        // m++
        b.get(L_M);
        b.i32Const(1);
        b.i32Add();
        b.set(L_M);
        b.br(0); // repeat $loop_m
      b.end(); // $loop_m
      b.end(); // $break_m
    b.end(); // if (count > 0)

    // relPos++
    b.get(L_REL_POS);
    b.i32Const(1);
    b.i32Add();
    b.set(L_REL_POS);
    b.br(0); // repeat $loop_dp
  b.end(); // $loop_dp
  b.end(); // $break_dp

  // --- Backtrack Loop ---
  // curr = blockSize
  b.get(P_BLOCK_SIZE);
  b.set(L_CURR);

  // tokCount = 0
  b.i32Const(0);
  b.set(L_TOK_COUNT);

  b.block(); // $break_backtrack
  b.loop();  // $loop_backtrack
    b.get(L_CURR);
    b.i32Const(0);
    b.i32LeS();
    b.brIf(1);

    // prev = dpFrom[curr]
    b.get(L_PTR_DP_FROM);
    b.get(L_CURR);
    b.i32Const(2);
    b.i32Shl();
    b.i32Add();
    b.i32Load(2, 0);
    b.set(L_PREV);

    // dist = dpDist[curr]
    b.get(L_PTR_DP_DIST);
    b.get(L_CURR);
    b.i32Const(1);
    b.i32Shl();
    b.i32Add();
    b.i32Load16U(1, 0);
    b.set(L_DIST);

    // if (dist == 0)
    b.get(L_DIST);
    b.i32Const(0);
    b.i32Eq();
    b.ifBlock();
      // tokenLens[tokCount] = data[curr - 1]
      b.get(L_PTR_TOKEN_LENS);
      b.get(L_TOK_COUNT);
      b.i32Const(1);
      b.i32Shl();
      b.i32Add();

      b.get(L_PTR_DATA);
      b.get(L_CURR);
      b.i32Const(1);
      b.i32Sub();
      b.i32Add();
      b.i32Load8U(0, 0);
      b.i32Store16(1, 0);

      // tokenDists[tokCount] = 0
      b.get(L_PTR_TOKEN_DISTS);
      b.get(L_TOK_COUNT);
      b.i32Const(1);
      b.i32Shl();
      b.i32Add();
      b.i32Const(0);
      b.i32Store16(1, 0);
    b.end();

    // if (dist != 0)
    b.get(L_DIST);
    b.i32Const(0);
    b.i32Ne();
    b.ifBlock();
      // tokenLens[tokCount] = curr - prev
      b.get(L_PTR_TOKEN_LENS);
      b.get(L_TOK_COUNT);
      b.i32Const(1);
      b.i32Shl();
      b.i32Add();

      b.get(L_CURR);
      b.get(L_PREV);
      b.i32Sub();
      b.i32Store16(1, 0);

      // tokenDists[tokCount] = dist
      b.get(L_PTR_TOKEN_DISTS);
      b.get(L_TOK_COUNT);
      b.i32Const(1);
      b.i32Shl();
      b.i32Add();

      b.get(L_DIST);
      b.i32Store16(1, 0);
    b.end();

    // tokCount++
    b.get(L_TOK_COUNT);
    b.i32Const(1);
    b.i32Add();
    b.set(L_TOK_COUNT);

    // curr = prev
    b.get(L_PREV);
    b.set(L_CURR);
    b.br(0); // repeat $loop_backtrack
  b.end(); // $loop_backtrack
  b.end(); // $break_backtrack

  // --- In-place Reverse Tokens ---
  // revI = 0
  b.i32Const(0);
  b.set(L_REV_I);

  // revJ = tokCount - 1
  b.get(L_TOK_COUNT);
  b.i32Const(1);
  b.i32Sub();
  b.set(L_REV_J);

  b.block(); // $break_rev
  b.loop();  // $loop_rev
    b.get(L_REV_I);
    b.get(L_REV_J);
    b.i32GeS();
    b.brIf(1);

    // tmpL = tokenLens[revI]
    b.get(L_PTR_TOKEN_LENS);
    b.get(L_REV_I);
    b.i32Const(1);
    b.i32Shl();
    b.i32Add();
    b.i32Load16U(1, 0);
    b.set(L_TMP_L);

    // tmpD = tokenDists[revI]
    b.get(L_PTR_TOKEN_DISTS);
    b.get(L_REV_I);
    b.i32Const(1);
    b.i32Shl();
    b.i32Add();
    b.i32Load16U(1, 0);
    b.set(L_TMP_D);

    // tokenLens[revI] = tokenLens[revJ]
    b.get(L_PTR_TOKEN_LENS);
    b.get(L_REV_I);
    b.i32Const(1);
    b.i32Shl();
    b.i32Add();
    b.get(L_PTR_TOKEN_LENS);
    b.get(L_REV_J);
    b.i32Const(1);
    b.i32Shl();
    b.i32Add();
    b.i32Load16U(1, 0);
    b.i32Store16(1, 0);

    // tokenDists[revI] = tokenDists[revJ]
    b.get(L_PTR_TOKEN_DISTS);
    b.get(L_REV_I);
    b.i32Const(1);
    b.i32Shl();
    b.i32Add();
    b.get(L_PTR_TOKEN_DISTS);
    b.get(L_REV_J);
    b.i32Const(1);
    b.i32Shl();
    b.i32Add();
    b.i32Load16U(1, 0);
    b.i32Store16(1, 0);

    // tokenLens[revJ] = tmpL
    b.get(L_PTR_TOKEN_LENS);
    b.get(L_REV_J);
    b.i32Const(1);
    b.i32Shl();
    b.i32Add();
    b.get(L_TMP_L);
    b.i32Store16(1, 0);

    // tokenDists[revJ] = tmpD
    b.get(L_PTR_TOKEN_DISTS);
    b.get(L_REV_J);
    b.i32Const(1);
    b.i32Shl();
    b.i32Add();
    b.get(L_TMP_D);
    b.i32Store16(1, 0);

    // revI++
    b.get(L_REV_I);
    b.i32Const(1);
    b.i32Add();
    b.set(L_REV_I);

    // revJ--
    b.get(L_REV_J);
    b.i32Const(1);
    b.i32Sub();
    b.set(L_REV_J);

    b.br(0); // repeat $loop_rev
  b.end(); // $loop_rev
  b.end(); // $break_rev

  // Return tokCount
  b.get(L_TOK_COUNT);
  b.end(); // End of function body

  // Encode function body size and push to code section
  const bodyBytes = new ByteEmitter();
  bodyBytes.u32(b.bytes.length);
  for (let i = 0; i < b.bytes.length; i++) bodyBytes.u8(b.bytes[i]);
  codeSec.bytes.push(...bodyBytes.bytes);

  root.section(10, codeSec.bytes);
  return new Uint8Array(root.bytes);
}

export interface WasmBlockViews {
  data: Uint8Array;
  matchCount: Uint8Array;
  matchLens: Uint16Array;
  matchDists: Uint16Array;
  dpCost: Float32Array;
  dpFrom: Int32Array;
  dpDist: Uint16Array;
  tokenLens: Uint16Array;
  tokenDists: Uint16Array;
}

export interface WasmTables {
  litCosts: Float32Array;
  lenCost: Float32Array;
  dCostTable: Float32Array;
}

let wasmInstance: WebAssembly.Instance | null = null;
let wasmMemory: WebAssembly.Memory | null = null;
let wasmSupported = false;

export function getWasmMemory(): WebAssembly.Memory | null {
  return wasmMemory;
}

export function isWasmAvailable(): boolean {
  return wasmSupported && wasmInstance !== null;
}

export function initWasm(initialPages = 256): boolean {
  if (wasmSupported && wasmInstance !== null) return true;
  try {
    const wasmBytes = buildOptimalParseWasm();
    if (!WebAssembly.validate(wasmBytes)) {
      console.error('[WARN] WebAssembly validation failed; falling back to pure JS.');
      return false;
    }
    wasmMemory = new WebAssembly.Memory({ initial: initialPages, maximum: 2048 });
    const module = new WebAssembly.Module(wasmBytes);
    wasmInstance = new WebAssembly.Instance(module, { env: { memory: wasmMemory } });
    wasmSupported = true;
    return true;
  } catch (err: any) {
    console.error(`[WARN] WebAssembly init failed: ${err?.message}; falling back to pure JS.`);
    wasmInstance = null;
    wasmMemory = null;
    wasmSupported = false;
    return false;
  }
}

export function ensureWasmMemoryForBlock(blockSize: number): boolean {
  if (!wasmMemory) return false;
  const neededBytes = BLOCK_BASE + blockSize * 48 + 64;
  const currentBytes = wasmMemory.buffer.byteLength;
  if (neededBytes > currentBytes) {
    const extraPages = Math.ceil((neededBytes - currentBytes) / 65536);
    try {
      wasmMemory.grow(extraPages);
    } catch {
      return false;
    }
  }
  return true;
}

export function getWasmBlockViews(blockSize: number): WasmBlockViews {
  if (!wasmMemory) throw new Error('WASM memory not initialized');
  const buf = wasmMemory.buffer;

  const ptrData = BLOCK_BASE;
  const ptrMatchCount = ptrData + blockSize;
  const ptrMatchLens = (ptrMatchCount + blockSize + 3) & ~3;
  const ptrMatchDists = ptrMatchLens + (blockSize << 4);
  const ptrDpCost = ptrMatchDists + (blockSize << 4);
  const ptrDpFrom = ptrDpCost + ((blockSize + 1) << 2);
  const ptrDpDist = ptrDpFrom + ((blockSize + 1) << 2);
  const ptrTokenLens = (ptrDpDist + ((blockSize + 1) << 1) + 3) & ~3;
  const ptrTokenDists = ptrTokenLens + (blockSize << 1);

  return {
    data: new Uint8Array(buf, ptrData, blockSize),
    matchCount: new Uint8Array(buf, ptrMatchCount, blockSize),
    matchLens: new Uint16Array(buf, ptrMatchLens, blockSize << 3),
    matchDists: new Uint16Array(buf, ptrMatchDists, blockSize << 3),
    dpCost: new Float32Array(buf, ptrDpCost, blockSize + 1),
    dpFrom: new Int32Array(buf, ptrDpFrom, blockSize + 1),
    dpDist: new Uint16Array(buf, ptrDpDist, blockSize + 1),
    tokenLens: new Uint16Array(buf, ptrTokenLens, blockSize),
    tokenDists: new Uint16Array(buf, ptrTokenDists, blockSize),
  };
}

export function getWasmTables(): WasmTables {
  if (!wasmMemory) throw new Error('WASM memory not initialized');
  const buf = wasmMemory.buffer;
  return {
    litCosts: new Float32Array(buf, LIT_COSTS_PTR, 286),
    lenCost: new Float32Array(buf, LEN_COST_PTR, 259),
    dCostTable: new Float32Array(buf, D_COST_PTR, 32769),
  };
}

export function runOptimalParseWasm(blockSize: number, stepBig = 4): number {
  if (!wasmInstance) throw new Error('WASM not initialized');
  const exports = wasmInstance.exports as any;
  return exports.optimalParse(blockSize, stepBig);
}
