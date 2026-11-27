// Fast bitstream writer for Deflate (LSB first).

export class BitWriter {
  public buf: Uint8Array;
  public pos: number = 0;
  private bitBuf: number = 0;
  private bitCount: number = 0;

  constructor(initialCapacity = 65536) {
    this.buf = new Uint8Array(initialCapacity);
  }

  private ensureCapacity(needed: number): void {
    if (this.pos + needed > this.buf.length) {
      let newCap = Math.max(this.buf.length * 2, this.pos + needed + 1024);
      const newBuf = new Uint8Array(newCap);
      newBuf.set(this.buf.subarray(0, this.pos), 0);
      this.buf = newBuf;
    }
  }

  public writeBits(val: number, bits: number): void {
    if (bits === 0) return;
    this.bitBuf |= (val & ((1 << bits) - 1)) << this.bitCount;
    this.bitCount += bits;
    while (this.bitCount >= 8) {
      if (this.pos >= this.buf.length) this.ensureCapacity(1024);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCount -= 8;
    }
  }

  public flushByte(): void {
    if (this.bitCount > 0) {
      if (this.pos >= this.buf.length) this.ensureCapacity(16);
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCount = 0;
    }
  }

  public finish(): Uint8Array {
    this.flushByte();
    return this.buf.subarray(0, this.pos);
  }
}
