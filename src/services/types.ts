import type { CaptureStatus, SubtitlePayload, UserSettings } from '../types/messages';

export interface AudioChunk {
  /** Mono 16-bit signed linear PCM audio samples. */
  samples: Int16Array;
  sampleRate: number;
  isFinal: boolean;
  durationMs: number;
  timestamp: number;
}

export interface ProviderCallbacks {
  onInterim: (payload: SubtitlePayload) => void;
  onFinal: (payload: SubtitlePayload) => void;
  onStatus: (status: CaptureStatus, message?: string, error?: string) => void;
}

export interface TranslationAudioProvider {
  readonly name: string;
  connect(settings: UserSettings, callbacks: ProviderCallbacks): Promise<void>;
  sendAudioChunk(chunk: AudioChunk): Promise<void>;
  flush(): Promise<void>;
  updateSettings(settings: UserSettings): void;
  disconnect(): Promise<void>;
}
