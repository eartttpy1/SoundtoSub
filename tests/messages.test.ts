import { describe, expect, it } from 'vitest';
import {
  DEFAULT_USER_SETTINGS,
  SETTINGS_STORAGE_KEY,
  isExtensionMessage,
  type ExtensionMessage,
} from '../src/types/messages';

describe('SETTINGS_STORAGE_KEY', () => {
  it('equals userSettings', () => {
    expect(SETTINGS_STORAGE_KEY).toBe('userSettings');
  });
});

describe('DEFAULT_USER_SETTINGS', () => {
  it('provides expected BYOK defaults for JP -> TH translation', () => {
    expect(DEFAULT_USER_SETTINGS.provider).toBe('gemini');
    expect(DEFAULT_USER_SETTINGS.apiKey).toBe('');
    expect(DEFAULT_USER_SETTINGS.sourceLang).toBe('ja');
    expect(DEFAULT_USER_SETTINGS.targetLang).toBe('th');
    expect(DEFAULT_USER_SETTINGS.dualSub).toBe(true);
    expect(DEFAULT_USER_SETTINGS.syncProfile).toBe('balanced');
    expect(DEFAULT_USER_SETTINGS.wordRevealMode).toBe('smooth');
    expect(DEFAULT_USER_SETTINGS.showStreamingCursor).toBe(true);
    expect(DEFAULT_USER_SETTINGS.lookaheadDelayMs).toBe(0);
    expect(DEFAULT_USER_SETTINGS.glossary).toEqual([]);
  });

  it('includes valid default subtitleStyle values', () => {
    const { subtitleStyle } = DEFAULT_USER_SETTINGS;
    expect(subtitleStyle.fontSize).toBeGreaterThan(0);
    expect(subtitleStyle.color).toMatch(/^#[0-9a-fA-F]{6}$/);
    expect(subtitleStyle.backgroundColor).toMatch(/^#[0-9a-fA-F]{6}$/);
    expect(subtitleStyle.backgroundOpacity).toBeGreaterThanOrEqual(0);
    expect(subtitleStyle.backgroundOpacity).toBeLessThanOrEqual(1);
    expect(['bottom', 'top']).toContain(subtitleStyle.position);
    expect(subtitleStyle.bottomOffset).toBeGreaterThanOrEqual(0);
  });
});

describe('isExtensionMessage', () => {
  const samplePayload = {
    id: 'cue-1',
    sourceText: 'こんにちは',
    translatedText: 'สวัสดี',
    timestamp: 1200,
    isFinal: true,
  };

  const validMessages: ExtensionMessage[] = [
    { type: 'START_CAPTURE', target: 'background', tabId: 42 },
    { type: 'STOP_CAPTURE', target: 'background', tabId: 42 },
    {
      type: 'INIT_AUDIO',
      target: 'offscreen',
      streamId: 'stream-123',
      tabId: 42,
      settings: DEFAULT_USER_SETTINGS,
    },
    {
      type: 'SUBTITLE_INTERIM',
      target: 'content',
      sequenceId: 1,
      utteranceId: 'utt-1',
      isFinal: false,
      latencyMs: 320,
      payload: { ...samplePayload, isFinal: false },
    },
    {
      type: 'SUBTITLE_FINAL',
      target: 'content',
      sequenceId: 2,
      utteranceId: 'utt-1',
      isFinal: true,
      latencyMs: 410,
      payload: samplePayload,
    },
    {
      type: 'SUBTITLE_STREAM_CHUNK',
      target: 'content',
      utteranceId: 'utt-1',
      sequenceId: 3,
      revision: 1,
      sourceText: 'こんにちは',
      translatedText: 'สวัสดี',
      isStreaming: true,
      isFinal: false,
      ttftMs: 190,
      totalLatencyMs: 240,
    },
    {
      type: 'STATUS_UPDATE',
      target: 'popup',
      status: 'capturing',
      tabId: 42,
      message: 'Streaming audio',
    },
    {
      type: 'SETTINGS_UPDATED',
      target: 'offscreen',
      settings: DEFAULT_USER_SETTINGS,
    },
    {
      type: 'VIDEO_FULLSCREEN_CHANGED',
      target: 'background',
      payload: { isFullscreen: true },
    },
  ];

  it.each(validMessages)('accepts valid $type message', (msg) => {
    expect(isExtensionMessage(msg)).toBe(true);
  });

  it('accepts minimal objects carrying each valid message type', () => {
    const validTypes = [
      'START_CAPTURE',
      'STOP_CAPTURE',
      'INIT_AUDIO',
      'SUBTITLE_INTERIM',
      'SUBTITLE_FINAL',
      'SUBTITLE_STREAM_CHUNK',
      'STATUS_UPDATE',
      'SETTINGS_UPDATED',
      'VIDEO_FULLSCREEN_CHANGED',
    ] as const;

    for (const type of validTypes) {
      expect(isExtensionMessage({ type })).toBe(true);
    }
  });

  it('rejects null, undefined, and primitive values', () => {
    expect(isExtensionMessage(null)).toBe(false);
    expect(isExtensionMessage(undefined)).toBe(false);
    expect(isExtensionMessage('START_CAPTURE')).toBe(false);
    expect(isExtensionMessage(123)).toBe(false);
    expect(isExtensionMessage(true)).toBe(false);
    expect(isExtensionMessage(false)).toBe(false);
    expect(isExtensionMessage(Symbol('type'))).toBe(false);
  });

  it('rejects arrays, empty objects, and objects with missing or unknown type', () => {
    expect(isExtensionMessage([])).toBe(false);
    expect(isExtensionMessage(['START_CAPTURE'])).toBe(false);
    expect(isExtensionMessage({})).toBe(false);
    expect(isExtensionMessage({ target: 'background' })).toBe(false);
    expect(isExtensionMessage({ type: undefined })).toBe(false);
    expect(isExtensionMessage({ type: null })).toBe(false);
    expect(isExtensionMessage({ type: 42 })).toBe(false);
    expect(isExtensionMessage({ type: '' })).toBe(false);
    expect(isExtensionMessage({ type: 'start_capture' })).toBe(false);
    expect(isExtensionMessage({ type: 'UNKNOWN_MESSAGE' })).toBe(false);
  });
});
