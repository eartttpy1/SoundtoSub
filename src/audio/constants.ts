export const PCM_PROCESSOR_NAME = 'pcm-processor';
export const TARGET_SAMPLE_RATE = 16000;
/** 100 ms chunk at 16 kHz mono Int16 PCM = 1,600 samples / 3,200 bytes. */
export const DEFAULT_PCM_FRAME_SIZE = 1600;
export const PCM_CHUNK_DURATION_MS = 100;
export const SILENCE_KEEPALIVE_AFTER_MS = 2000;
export const MAX_UTTERANCE_MS = 5000;

export interface PcmChunkMessage {
  type: 'pcm-chunk';
  samples: Int16Array;
  sampleRate: number;
  rms: number;
}

export function isPcmChunkMessage(value: unknown): value is PcmChunkMessage {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    candidate.type === 'pcm-chunk' &&
    candidate.samples instanceof Int16Array &&
    typeof candidate.sampleRate === 'number' &&
    typeof candidate.rms === 'number'
  );
}
