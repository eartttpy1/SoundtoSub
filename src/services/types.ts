import type {
  CaptureStatus,
  SubtitlePayload,
  SubtitleStreamChunkMessage,
  UserSettings,
} from '../types/messages';

export interface AudioChunk {
  /** Mono 16-bit signed linear PCM audio samples. */
  samples: Int16Array;
  sampleRate: number;
  isFinal: boolean;
  durationMs: number;
  timestamp: number;
}

export interface StreamingPcmFrame {
  /** Fixed 100 ms mono Int16 PCM frame (1,600 samples / 3,200 bytes @ 16 kHz). */
  samples: Int16Array;
  sampleRate: number;
  rms: number;
  timestamp: number;
}

export interface StreamDelta {
  utteranceId: string;
  sequenceId: number;
  revision: number;
  sourceText: string;
  translatedText: string;
  isStreaming: boolean;
  isFinal: boolean;
  ttftMs?: number;
  totalLatencyMs?: number;
  timestamp?: number;
}

export interface TranslateStreamInput {
  utteranceId: string;
  sequenceId: number;
  sourceText: string;
  contextPrompt?: string;
  isFinal: boolean;
}

export type TranslateStreamCallback = (delta: StreamDelta) => void;

export interface ProviderCallbacks {
  onInterim: (payload: SubtitlePayload) => void;
  onFinal: (payload: SubtitlePayload) => void;
  onStreamChunk?: (chunk: SubtitleStreamChunkMessage) => void;
  onStatus: (status: CaptureStatus, message?: string, error?: string) => void;
}

export interface TranslationAudioProvider {
  readonly name: string;
  connect(settings: UserSettings, callbacks: ProviderCallbacks): Promise<void>;
  sendAudioChunk(chunk: AudioChunk): Promise<void>;
  /** Optional true token-streaming translation method (SSE / ReadableStream). */
  translateStream?(
    input: TranslateStreamInput,
    signal: AbortSignal,
    onDelta: TranslateStreamCallback,
  ): Promise<void>;
  /** Optional low-latency path for persistent WebSocket providers (100 ms PCM frames). */
  sendStreamFrame?(frame: StreamingPcmFrame): void;
  /** Optional keep-alive signal sent during extended silence (>2 s) to prevent reconnect lag. */
  sendKeepAlive?(): void;
  flush(): Promise<void>;
  updateSettings(settings: UserSettings): void;
  disconnect(): Promise<void>;
}
