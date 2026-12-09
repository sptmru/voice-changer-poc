/** Streaming zero-delay area resampling when downsampling, and interpolation when upsampling.
 * Fractional phase survives chunk boundaries. Box averaging provides basic anti-aliasing. */
export class Resampler {
  private phase = 0;
  private area = 0;
  private previous: number | undefined;

  constructor(readonly from: number, readonly to: number) {}

  run(input: Float32Array): Float32Array {
    if (this.from === this.to) return input;
    const out = new Float32Array(Math.ceil(input.length * this.to / this.from) + 2);
    let used = 0;
    for (const sample of input) {
      if (this.from > this.to) {
        const first = Math.min(this.to, this.from - this.phase);
        this.area += sample * first;
        this.phase += first;
        if (this.phase === this.from) {
          out[used++] = this.area / this.from;
          this.phase = this.to - first;
          this.area = sample * this.phase;
        }
      } else {
        this.previous ??= sample;
        while (this.phase < this.to) {
          out[used++] = this.previous + (sample - this.previous) * (this.phase / this.to);
          this.phase += this.from;
        }
        this.phase -= this.to;
        this.previous = sample;
      }
    }
    return out.subarray(0, used);
  }
}

export function pcm16(value: number) {
  return Math.round(Math.max(-1, Math.min(1, value)) * (value < 0 ? 32768 : 32767));
}
export function dbFromPower(power: number) {
  return Math.max(-90, 10 * Math.log10(Math.max(1e-9, power)));
}

export function encodeMulaw(sample: number) {
  const sign = sample < 0 ? 0x80 : 0;
  const biased = Math.min(32635, Math.abs(sample)) + 132;
  const exponent = Math.max(0, Math.floor(Math.log2(biased)) - 7);
  const mantissa = (biased >> (exponent + 3)) & 15;
  return ~(sign | (exponent << 4) | mantissa) & 255;
}

export function decodeMulaw(byte: number) {
  const value = ~byte & 255;
  const expanded = (((value & 15) << 3) + 132) << ((value >> 4) & 7);
  return (value & 128) === 0 ? expanded - 132 : 132 - expanded;
}

export const phonePcm = (input: Int16Array) => input.map(sample => decodeMulaw(encodeMulaw(sample)));

export class PlaybackQueue {
  private blocks: { pcm: Float32Array; units: number; id: number; offset: number }[] = [];
  length = 0;
  released = 0;

  constructor(readonly capacity: number) {}

  push(pcm: Float32Array, units: number, id: number) {
    if (this.length + pcm.length > this.capacity || !pcm.length) {
      this.released += units;
      return false;
    }
    this.blocks.push({ pcm, units, id, offset: 0 });
    this.length += pcm.length;
    return true;
  }

  pull(output: Float32Array, first: (id: number, at: number) => void, consumed?: (id: number, count: number, through: number) => void) {
    let written = 0;
    while (written < output.length && this.blocks.length) {
      const block = this.blocks[0];
      if (!block.offset) first(block.id, written);
      const count = Math.min(output.length - written, block.pcm.length - block.offset);
      output.set(block.pcm.subarray(block.offset, block.offset + count), written);
      block.offset += count;
      written += count;
      this.length -= count;
      consumed?.(block.id, count, written);
      if (block.offset === block.pcm.length) {
        this.released += block.units;
        this.blocks.shift();
      }
    }
    return written;
  }

  clear() {
    for (const block of this.blocks) this.released += block.units;
    const discarded = this.length;
    this.blocks = [];
    this.length = 0;
    return discarded;
  }
}
