/**
 * Standalone AudioWorkletProcessor that mixes tab audio to mono, resamples
 * to 16 kHz linear PCM (Int16), and posts fixed-size chunks to the offscreen
 * document main thread.
 *
 * Compiled by Vite as a standalone classic script (`dist/pcm-processor.js`)
 * and loaded via `chrome.runtime.getURL('pcm-processor.js')` (CSP 'self' safe).
 * Do NOT import DOM modules or Node APIs here.
 */

interface PcmProcessorOptions {
  targetSampleRate?: number;
  frameSize?: number;
}

const DEFAULT_TARGET_SAMPLE_RATE = 16000;
const DEFAULT_FRAME_SIZE = 1600; // 100 ms at 16 kHz (3,200 bytes Int16 PCM)

function parseProcessorOptions(raw: unknown): Required<PcmProcessorOptions> {
  const opts = typeof raw === 'object' && raw !== null ? (raw as PcmProcessorOptions) : {};
  const targetSampleRate =
    typeof opts.targetSampleRate === 'number' && opts.targetSampleRate >= 8000
      ? opts.targetSampleRate
      : DEFAULT_TARGET_SAMPLE_RATE;
  const frameSize =
    typeof opts.frameSize === 'number' && opts.frameSize >= 64
      ? Math.floor(opts.frameSize)
      : DEFAULT_FRAME_SIZE;
  return { targetSampleRate, frameSize };
}

class PcmResamplerProcessor extends AudioWorkletProcessor {
  private readonly targetSampleRate: number;
  private readonly frameSize: number;
  private readonly resampleRatio: number;

  private phase = 0;
  private lastSample = 0;
  private hasLastSample = false;

  private frameBuffer: Float32Array;
  private frameWriteIndex = 0;

  constructor(options?: AudioWorkletProcessorOptions) {
    super(options);
    const parsed = parseProcessorOptions(options?.processorOptions);
    this.targetSampleRate = parsed.targetSampleRate;
    this.frameSize = parsed.frameSize;
    this.resampleRatio = sampleRate / this.targetSampleRate;
    this.frameBuffer = new Float32Array(this.frameSize);
  }

  private mixToMono(channels: Float32Array[]): Float32Array {
    const channelCount = channels.length;
    const frameLength = channels[0].length;
    if (channelCount === 1) {
      return channels[0];
    }

    const mono = new Float32Array(frameLength);
    const scale = 1 / channelCount;
    for (let ch = 0; ch < channelCount; ch++) {
      const channelData = channels[ch];
      for (let i = 0; i < frameLength; i++) {
        mono[i] += channelData[i] * scale;
      }
    }
    return mono;
  }

  private emitFrame(): void {
    const pcm16 = new Int16Array(this.frameSize);
    let sumSquares = 0;

    for (let i = 0; i < this.frameSize; i++) {
      const sample = Math.max(-1, Math.min(1, this.frameBuffer[i]));
      sumSquares += sample * sample;
      pcm16[i] = sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767);
    }

    const rms = Math.sqrt(sumSquares / this.frameSize);

    this.port.postMessage(
      {
        type: 'pcm-chunk',
        samples: pcm16,
        sampleRate: this.targetSampleRate,
        rms,
      },
      [pcm16.buffer],
    );

    this.frameWriteIndex = 0;
  }

  private pushSample(value: number): void {
    this.frameBuffer[this.frameWriteIndex] = value;
    this.frameWriteIndex += 1;
    if (this.frameWriteIndex >= this.frameSize) {
      this.emitFrame();
    }
  }

  override process(inputs: Float32Array[][]): boolean {
    const input = inputs[0];
    if (!input || input.length === 0 || input[0].length === 0) {
      return true;
    }

    const mono = this.mixToMono(input);
    const length = mono.length;

    if (this.resampleRatio === 1) {
      for (let i = 0; i < length; i++) {
        this.pushSample(mono[i]);
      }
      return true;
    }

    if (!this.hasLastSample) {
      this.lastSample = mono[0];
      this.hasLastSample = true;
    }

    // Linear interpolation across consecutive process() blocks using fractional phase.
    // Index -1 refers to the last sample of the previous block.
    let pos = this.phase;
    while (pos < length - 1) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = idx < 0 ? this.lastSample : mono[idx];
      const s1 = mono[idx + 1];
      this.pushSample(s0 + (s1 - s0) * frac);
      pos += this.resampleRatio;
    }

    this.phase = pos - length;
    this.lastSample = mono[length - 1];

    return true;
  }
}

registerProcessor('pcm-processor', PcmResamplerProcessor);
