import { DEFAULT_PCM_FRAME_SIZE, TARGET_SAMPLE_RATE } from './constants';

export interface PcmChunkResult {
  samples: Int16Array;
  sampleRate: number;
  rms: number;
}

/**
 * Accumulates mono floating-point audio samples and emits fixed-size Int16 PCM
 * frames (default: 1,600 samples = 3,200 bytes = 100 ms @ 16 kHz).
 */
export class PcmChunker {
  private readonly frameSize: number;
  private readonly sampleRate: number;
  private readonly buffer: Float32Array;
  private writeIndex = 0;

  constructor(
    frameSize: number = DEFAULT_PCM_FRAME_SIZE,
    sampleRate: number = TARGET_SAMPLE_RATE,
  ) {
    this.frameSize = Math.max(64, Math.floor(frameSize));
    this.sampleRate = sampleRate;
    this.buffer = new Float32Array(this.frameSize);
  }

  get chunkSize(): number {
    return this.frameSize;
  }

  get pendingSamples(): number {
    return this.writeIndex;
  }

  push(input: Float32Array | readonly number[]): PcmChunkResult[] {
    const emitted: PcmChunkResult[] = [];
    for (let i = 0; i < input.length; i++) {
      this.buffer[this.writeIndex] = input[i];
      this.writeIndex += 1;
      if (this.writeIndex >= this.frameSize) {
        emitted.push(this.drainFullFrame());
      }
    }
    return emitted;
  }

  reset(): void {
    this.writeIndex = 0;
  }

  private drainFullFrame(): PcmChunkResult {
    const pcm16 = new Int16Array(this.frameSize);
    let sumSquares = 0;

    for (let i = 0; i < this.frameSize; i++) {
      const sample = Math.max(-1, Math.min(1, this.buffer[i]));
      sumSquares += sample * sample;
      pcm16[i] = sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767);
    }

    this.writeIndex = 0;

    return {
      samples: pcm16,
      sampleRate: this.sampleRate,
      rms: Math.sqrt(sumSquares / this.frameSize),
    };
  }
}
