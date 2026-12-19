/**
 * Single Source of Truth for all Chrome runtime / tabs messages and user settings.
 * Do NOT break existing message schemas without updating all consumers
 * (background, offscreen, content, popup, options).
 */

export type MessageTarget = 'background' | 'offscreen' | 'content' | 'popup' | 'options';

export type TranslationProvider = 'openai' | 'gemini' | 'groq' | 'custom';

export interface GlossaryEntry {
  source: string;
  target: string;
}

export interface SubtitleStyle {
  fontSize: number;
  color: string;
  backgroundColor: string;
  backgroundOpacity: number;
  position: 'bottom' | 'top';
  bottomOffset: number;
}

export type SyncProfile = 'ultra-fast' | 'balanced' | 'accurate';

export interface SyncProfileConfig {
  endpointingMs: number;
  interimThrottleMs: number;
  maxUtteranceMs: number;
}

export const SYNC_PROFILE_CONFIG: Record<SyncProfile, SyncProfileConfig> = {
  'ultra-fast': {
    endpointingMs: 300,
    interimThrottleMs: 200,
    maxUtteranceMs: 5000,
  },
  balanced: {
    endpointingMs: 500,
    interimThrottleMs: 300,
    maxUtteranceMs: 5000,
  },
  accurate: {
    endpointingMs: 800,
    interimThrottleMs: 400,
    maxUtteranceMs: 5000,
  },
};

export type WordRevealMode = 'instant' | 'smooth';

export const SUBTITLE_STREAM_PORT_NAME = 'subtitle-stream';

export interface UserSettings {
  provider: TranslationProvider;
  /** Stored strictly in chrome.storage.local only (BYOK). Never hardcode keys. */
  apiKey: string;
  sourceLang: string;
  targetLang: string;
  dualSub: boolean;
  syncProfile: SyncProfile;
  wordRevealMode: WordRevealMode;
  showStreamingCursor: boolean;
  /**
   * Lookahead broadcast delay in ms (0 = off, 2000-5000 = delay video & audio
   * playback so AI translates ahead of what you see/hear for ~0 ms lip-sync).
   */
  lookaheadDelayMs: number;
  glossary: GlossaryEntry[];
  subtitleStyle: SubtitleStyle;
}

export const SETTINGS_STORAGE_KEY = 'userSettings';

export const DEFAULT_USER_SETTINGS: UserSettings = {
  provider: 'gemini',
  apiKey: '',
  sourceLang: 'ja',
  targetLang: 'th',
  dualSub: true,
  syncProfile: 'balanced',
  wordRevealMode: 'smooth',
  showStreamingCursor: true,
  lookaheadDelayMs: 0,
  glossary: [],
  subtitleStyle: {
    fontSize: 24,
    color: '#ffffff',
    backgroundColor: '#000000',
    backgroundOpacity: 0.65,
    position: 'bottom',
    bottomOffset: 64,
  },
};

export type CaptureStatus = 'idle' | 'starting' | 'capturing' | 'stopping' | 'error';

export interface SubtitlePayload {
  id: string;
  sourceText: string;
  translatedText: string;
  timestamp: number;
  isFinal: boolean;
  durationMs?: number;
  sequenceId?: number;
  utteranceId?: string;
  latencyMs?: number;
}

export interface StartCaptureMessage {
  type: 'START_CAPTURE';
  target?: 'background';
  tabId?: number;
}

export interface StopCaptureMessage {
  type: 'STOP_CAPTURE';
  target?: 'background';
  tabId?: number;
}

export interface InitAudioMessage {
  type: 'INIT_AUDIO';
  target: 'offscreen';
  streamId: string;
  tabId: number;
  settings: UserSettings;
}

export interface SubtitleInterimMessage {
  type: 'SUBTITLE_INTERIM';
  target?: 'background' | 'content';
  sequenceId: number;
  utteranceId: string;
  revision?: number;
  isStreaming?: boolean;
  isFinal: false;
  latencyMs?: number;
  ttftMs?: number;
  totalLatencyMs?: number;
  payload: SubtitlePayload;
}

export interface SubtitleFinalMessage {
  type: 'SUBTITLE_FINAL';
  target?: 'background' | 'content';
  sequenceId: number;
  utteranceId: string;
  revision?: number;
  isStreaming?: false;
  isFinal: true;
  latencyMs?: number;
  ttftMs?: number;
  totalLatencyMs?: number;
  payload: SubtitlePayload;
}

export interface SubtitleStreamChunkMessage {
  type: 'SUBTITLE_STREAM_CHUNK';
  target?: 'background' | 'content' | 'popup';
  utteranceId: string;
  sequenceId: number;
  revision: number;
  sourceText: string;
  translatedText: string;
  isStreaming: boolean;
  isFinal: boolean;
  durationMs?: number;
  ttftMs?: number;
  totalLatencyMs?: number;
  timestamp?: number;
}

export interface StatusUpdateMessage {
  type: 'STATUS_UPDATE';
  target?: MessageTarget;
  status: CaptureStatus;
  tabId?: number;
  message?: string;
  error?: string;
}

export interface SettingsUpdatedMessage {
  type: 'SETTINGS_UPDATED';
  target?: MessageTarget;
  settings: UserSettings;
}

export interface VideoFullscreenChangedMessage {
  type: 'VIDEO_FULLSCREEN_CHANGED';
  target?: 'background';
  payload: {
    isFullscreen: boolean;
  };
}

export type ExtensionMessage =
  | StartCaptureMessage
  | StopCaptureMessage
  | InitAudioMessage
  | SubtitleInterimMessage
  | SubtitleFinalMessage
  | SubtitleStreamChunkMessage
  | StatusUpdateMessage
  | SettingsUpdatedMessage
  | VideoFullscreenChangedMessage;

export interface MessageResponse<T = undefined> {
  ok: boolean;
  data?: T;
  error?: string;
}

export function isExtensionMessage(value: unknown): value is ExtensionMessage {
  if (typeof value !== 'object' || value === null || !('type' in value)) {
    return false;
  }
  const type = (value as { type: unknown }).type;
  return (
    type === 'START_CAPTURE' ||
    type === 'STOP_CAPTURE' ||
    type === 'INIT_AUDIO' ||
    type === 'SUBTITLE_INTERIM' ||
    type === 'SUBTITLE_FINAL' ||
    type === 'SUBTITLE_STREAM_CHUNK' ||
    type === 'STATUS_UPDATE' ||
    type === 'SETTINGS_UPDATED' ||
    type === 'VIDEO_FULLSCREEN_CHANGED'
  );
}
