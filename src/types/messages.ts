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

export interface UserSettings {
  provider: TranslationProvider;
  /** Stored strictly in chrome.storage.local only (BYOK). Never hardcode keys. */
  apiKey: string;
  sourceLang: string;
  targetLang: string;
  dualSub: boolean;
  syncProfile: SyncProfile;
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
  isFinal: false;
  latencyMs?: number;
  payload: SubtitlePayload;
}

export interface SubtitleFinalMessage {
  type: 'SUBTITLE_FINAL';
  target?: 'background' | 'content';
  sequenceId: number;
  utteranceId: string;
  isFinal: true;
  latencyMs?: number;
  payload: SubtitlePayload;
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
    type === 'STATUS_UPDATE' ||
    type === 'SETTINGS_UPDATED' ||
    type === 'VIDEO_FULLSCREEN_CHANGED'
  );
}
