import {
  MAX_UTTERANCE_MS,
  SILENCE_KEEPALIVE_AFTER_MS,
  TARGET_SAMPLE_RATE,
} from './constants';

export interface VadOptions {
  /** Sample rate of incoming frames in Hz (default 16000). */
  sampleRate?: number;
  /** RMS energy threshold above which a frame is considered speech (default 0.015). */
  energyThreshold?: number;
  /** Consecutive silent frames required to close an utterance (default 18). */
  silenceFrames?: number;
  /** Minimum active speech frames required to emit an utterance (default 4). */
  minSpeechFrames?: number;
  /** Maximum utterance duration before forcing emission in ms (default 12000). */
  maxUtteranceMs?: number;
  /** Interval for emitting in-progress speech snapshots in ms; 0 disables interim (default 2500). */
  interimIntervalMs?: number;
  /** Number of pre-roll frames preserved before speech onset (default 5). */
  preRollFrames?: number;
}

export interface VadSegment {
  samples: Int16Array;
  sampleRate: number;
  isFinal: boolean;
  durationMs: number;
  startedAt: number;
}

const DEFAULT_VAD_OPTIONS: Required<VadOptions> = {
  sampleRate: TARGET_SAMPLE_RATE,
  energyThreshold: 0.008,
  silenceFrames: 5, // 5 × 100 ms = 500 ms (balanced default)
  minSpeechFrames: 2, // 200 ms minimum speech
  maxUtteranceMs: MAX_UTTERANCE_MS, // 5,000 ms hard soft-finalize cap
  interimIntervalMs: 300,
  preRollFrames: 2, // 200 ms pre-roll
};

export interface SilenceKeepAliveOptions {
  /** RMS threshold below which a chunk counts as silence (default 0.004). */
  silenceThreshold?: number;
  /** Silence duration before switching to periodic keep-alive (default 2000 ms). */
  keepAliveAfterMs?: number;
  /** Interval between keep-alive signals while silent (default 1000 ms). */
  keepAliveIntervalMs?: number;
}

export interface SilenceGateDecision {
  isSpeech: boolean;
  shouldForwardAudio: boolean;
  shouldSendKeepAlive: boolean;
  silentDurationMs: number;
}

/**
 * Lightweight energy gate for persistent WebSocket streams.
 * Keeps sending silence keep-alives after >2s of pure silence instead of
 * closing the socket, avoiding reconnect latency when speech resumes.
 */
export class SilenceKeepAliveGate {
  private readonly silenceThreshold: number;
  private readonly keepAliveAfterMs: number;
  private readonly keepAliveIntervalMs: number;
  private silentDurationMs = 0;
  private sinceLastKeepAliveMs = 0;

  constructor(options?: SilenceKeepAliveOptions) {
    this.silenceThreshold = options?.silenceThreshold ?? 0.004;
    this.keepAliveAfterMs = options?.keepAliveAfterMs ?? SILENCE_KEEPALIVE_AFTER_MS;
    this.keepAliveIntervalMs = options?.keepAliveIntervalMs ?? 1000;
  }

  process(rms: number, chunkDurationMs: number): SilenceGateDecision {
    const duration = Math.max(0, chunkDurationMs);
    if (rms >= this.silenceThreshold) {
      this.silentDurationMs = 0;
      this.sinceLastKeepAliveMs = 0;
      return {
        isSpeech: true,
        shouldForwardAudio: true,
        shouldSendKeepAlive: false,
        silentDurationMs: 0,
      };
    }

    this.silentDurationMs += duration;
    if (this.silentDurationMs <= this.keepAliveAfterMs) {
      return {
        isSpeech: false,
        shouldForwardAudio: true,
        shouldSendKeepAlive: false,
        silentDurationMs: this.silentDurationMs,
      };
    }

    this.sinceLastKeepAliveMs += duration;
    const shouldSendKeepAlive = this.sinceLastKeepAliveMs >= this.keepAliveIntervalMs;
    if (shouldSendKeepAlive) {
      this.sinceLastKeepAliveMs = 0;
    }

    return {
      isSpeech: false,
      shouldForwardAudio: false,
      shouldSendKeepAlive,
      silentDurationMs: this.silentDurationMs,
    };
  }

  reset(): void {
    this.silentDurationMs = 0;
    this.sinceLastKeepAliveMs = 0;
  }
}

/**
 * Computes root-mean-square (RMS) amplitude normalized to [0, 1].
 */
export function calculateRms(samples: Int16Array | Float32Array): number {
  if (samples.length === 0) {
    return 0;
  }

  let sumSquares = 0;
  if (samples instanceof Int16Array) {
    for (let i = 0; i < samples.length; i++) {
      const normalized = samples[i] / 32768;
      sumSquares += normalized * normalized;
    }
  } else {
    for (let i = 0; i < samples.length; i++) {
      const sample = samples[i];
      sumSquares += sample * sample;
    }
  }

  return Math.sqrt(sumSquares / samples.length);
}

function toInt16Copy(samples: Int16Array | Float32Array): Int16Array {
  if (samples instanceof Int16Array) {
    return samples.slice();
  }
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  return out;
}

function concatInt16(chunks: readonly Int16Array[]): Int16Array {
  let totalLength = 0;
  for (const chunk of chunks) {
    totalLength += chunk.length;
  }
  const merged = new Int16Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

/**
 * Energy-based Voice Activity Detector with pre-roll buffering, hang-over
 * silence frames, interim snapshots, and maximum utterance duration caps.
 */
export class VoiceActivityDetector {
  private options: Required<VadOptions>;
  private preRoll: Int16Array[] = [];
  private activeFrames: Int16Array[] = [];
  private activeSampleCount = 0;
  private speechFrameCount = 0;
  private trailingSilenceCount = 0;
  private speaking = false;
  private utteranceStartedAt = 0;
  private lastInterimSampleCount = 0;

  constructor(options?: VadOptions) {
    this.options = {
      ...DEFAULT_VAD_OPTIONS,
      ...options,
    };
  }

  get isSpeaking(): boolean {
    return this.speaking;
  }

  updateOptions(options: Partial<VadOptions>): void {
    this.options = {
      ...this.options,
      ...options,
    };
  }

  processFrame(frame: Int16Array | Float32Array, rmsOverride?: number): VadSegment | null {
    if (frame.length === 0) {
      return null;
    }

    const pcmFrame = toInt16Copy(frame);
    const rms = typeof rmsOverride === 'number' ? rmsOverride : calculateRms(pcmFrame);
    const isVoice = rms >= this.options.energyThreshold;
    const now = Date.now();

    if (!this.speaking) {
      if (isVoice) {
        this.speaking = true;
        this.utteranceStartedAt = now;
        this.activeFrames = [...this.preRoll, pcmFrame];
        this.activeSampleCount = this.activeFrames.reduce((sum, c) => sum + c.length, 0);
        this.preRoll = [];
        this.speechFrameCount = 1;
        this.trailingSilenceCount = 0;
        this.lastInterimSampleCount = 0;
      } else {
        this.pushPreRoll(pcmFrame);
      }
      return null;
    }

    this.activeFrames.push(pcmFrame);
    this.activeSampleCount += pcmFrame.length;

    if (isVoice) {
      this.speechFrameCount += 1;
      this.trailingSilenceCount = 0;
    } else {
      this.trailingSilenceCount += 1;
    }

    const durationMs = this.samplesToMs(this.activeSampleCount);

    if (durationMs >= this.options.maxUtteranceMs) {
      return this.finalizeUtterance(true);
    }

    if (this.trailingSilenceCount >= this.options.silenceFrames) {
      return this.finalizeUtterance(false);
    }

    if (
      this.options.interimIntervalMs > 0 &&
      this.speechFrameCount >= this.options.minSpeechFrames &&
      this.samplesToMs(this.activeSampleCount - this.lastInterimSampleCount) >=
        this.options.interimIntervalMs
    ) {
      this.lastInterimSampleCount = this.activeSampleCount;
      return {
        samples: concatInt16(this.activeFrames),
        sampleRate: this.options.sampleRate,
        isFinal: false,
        durationMs,
        startedAt: this.utteranceStartedAt,
      };
    }

    return null;
  }

  flush(): VadSegment | null {
    if (!this.speaking || this.activeFrames.length === 0) {
      this.reset();
      return null;
    }
    return this.finalizeUtterance(false);
  }

  reset(): void {
    this.preRoll = [];
    this.activeFrames = [];
    this.activeSampleCount = 0;
    this.speechFrameCount = 0;
    this.trailingSilenceCount = 0;
    this.speaking = false;
    this.utteranceStartedAt = 0;
    this.lastInterimSampleCount = 0;
  }

  private pushPreRoll(frame: Int16Array): void {
    if (this.options.preRollFrames <= 0) {
      this.preRoll = [];
      return;
    }
    this.preRoll.push(frame);
    while (this.preRoll.length > this.options.preRollFrames) {
      this.preRoll.shift();
    }
  }

  private samplesToMs(sampleCount: number): number {
    return (sampleCount / this.options.sampleRate) * 1000;
  }

  private finalizeUtterance(keepPreRoll: boolean): VadSegment | null {
    const meetsMinSpeech = this.speechFrameCount >= this.options.minSpeechFrames;
    const segment: VadSegment | null = meetsMinSpeech
      ? {
          samples: concatInt16(this.activeFrames),
          sampleRate: this.options.sampleRate,
          isFinal: true,
          durationMs: this.samplesToMs(this.activeSampleCount),
          startedAt: this.utteranceStartedAt,
        }
      : null;

    const tail = keepPreRoll ? this.activeFrames.slice(-this.options.preRollFrames) : [];
    this.reset();
    if (keepPreRoll && this.options.preRollFrames > 0) {
      this.preRoll = tail;
    }

    return segment;
  }
}
