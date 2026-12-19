export const PCM_PROCESSOR_NAME = 'pcm-processor';
export const TARGET_SAMPLE_RATE = 16000;
export const DEFAULT_PCM_FRAME_SIZE = 512;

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
