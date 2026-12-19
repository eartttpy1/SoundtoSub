import {
  DEFAULT_USER_SETTINGS,
  SETTINGS_STORAGE_KEY,
  SUBTITLE_STREAM_PORT_NAME,
  isExtensionMessage,
  type SubtitlePayload,
  type UserSettings,
  type VideoFullscreenChangedMessage,
} from '../types/messages';
import { SubtitleOverlay, mergeUserSettings } from './overlay';
import { VideoDelayer, computeSubtitleDisplayDelayMs } from './videoDelayer';

interface DocumentWithWebkitFullscreen extends Document {
  webkitFullscreenElement?: Element | null;
}

const HISTORY_STORAGE_KEY = 'subtitleHistory';
const MAX_HISTORY_ENTRIES = 500;
const INIT_GUARD_KEY = '__livesubJpThContentInitialized';

type GuardedWindow = Window & { [INIT_GUARD_KEY]?: boolean };

async function loadInitialSettings(): Promise<UserSettings> {
  try {
    const stored = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
    const raw = stored[SETTINGS_STORAGE_KEY] as Partial<UserSettings> | undefined;
    return mergeUserSettings(raw);
  } catch {
    return DEFAULT_USER_SETTINGS;
  }
}

let historyWriteChain: Promise<void> = Promise.resolve();

function appendSubtitleHistory(entry: SubtitlePayload): void {
  if (!entry.isFinal) {
    return;
  }
  if (!entry.sourceText.trim() && !entry.translatedText.trim()) {
    return;
  }

  historyWriteChain = historyWriteChain
    .then(async () => {
      const stored = await chrome.storage.local.get(HISTORY_STORAGE_KEY);
      const rawList = stored[HISTORY_STORAGE_KEY];
      const existing: SubtitlePayload[] = Array.isArray(rawList)
        ? rawList.filter(
            (item): item is SubtitlePayload =>
              typeof item === 'object' && item !== null && 'id' in item,
          )
        : [];

      const duplicateIndex = existing.findIndex((item) => item.id === entry.id);
      if (duplicateIndex >= 0) {
        existing[duplicateIndex] = entry;
      } else {
        existing.push(entry);
      }

      const trimmed =
        existing.length > MAX_HISTORY_ENTRIES
          ? existing.slice(existing.length - MAX_HISTORY_ENTRIES)
          : existing;

      await chrome.storage.local.set({ [HISTORY_STORAGE_KEY]: trimmed });
    })
    .catch(() => {
      // Ignore storage errors (e.g., extension reloaded while page is still open).
    });
}

function bootstrap(): void {
  const guardedWindow = window as GuardedWindow;
  if (guardedWindow[INIT_GUARD_KEY]) {
    return;
  }
  guardedWindow[INIT_GUARD_KEY] = true;

  let activeSettings: UserSettings = DEFAULT_USER_SETTINGS;
  let isCapturing = false;
  const scheduledTimers = new Set<number>();

  const clearScheduledSubtitles = (): void => {
    for (const timerId of scheduledTimers) {
      window.clearTimeout(timerId);
    }
    scheduledTimers.clear();
  };

  const scheduleDisplay = (
    chunkTimestampMs: number | undefined,
    renderFn: () => void,
  ): void => {
    const delayMs = computeSubtitleDisplayDelayMs(
      chunkTimestampMs,
      activeSettings.lookaheadDelayMs ?? 0,
    );
    if (delayMs <= 0) {
      renderFn();
      return;
    }
    const timerId = window.setTimeout(() => {
      scheduledTimers.delete(timerId);
      renderFn();
    }, delayMs);
    scheduledTimers.add(timerId);
  };

  const overlay = new SubtitleOverlay(DEFAULT_USER_SETTINGS);
  const videoDelayer = new VideoDelayer({
    onUnavailable: (reason) => {
      overlay.showStatus('capturing', reason);
    },
  });

  const syncLookaheadState = (): void => {
    videoDelayer.configure(activeSettings.lookaheadDelayMs ?? 0, isCapturing);
  };

  void loadInitialSettings().then((settings) => {
    activeSettings = settings;
    overlay.applySettings(settings);
    syncLookaheadState();
  });

  let lastFullscreenState: boolean | null = null;
  const notifyFullscreenChange = (): void => {
    const doc = document as DocumentWithWebkitFullscreen;
    const isFullscreen = Boolean(doc.fullscreenElement ?? doc.webkitFullscreenElement);
    if (lastFullscreenState === isFullscreen) {
      return;
    }
    lastFullscreenState = isFullscreen;

    const message: VideoFullscreenChangedMessage = {
      type: 'VIDEO_FULLSCREEN_CHANGED',
      target: 'background',
      payload: { isFullscreen },
    };

    try {
      void chrome.runtime.sendMessage(message).catch(() => undefined);
    } catch {
      // Ignore if extension runtime context was invalidated after reload.
    }
  };

  document.addEventListener('fullscreenchange', notifyFullscreenChange);
  document.addEventListener('webkitfullscreenchange', notifyFullscreenChange);

  const handleIncomingMessage = (rawMessage: unknown): boolean => {
    if (!isExtensionMessage(rawMessage)) {
      return false;
    }

    switch (rawMessage.type) {
      case 'SUBTITLE_STREAM_CHUNK':
        scheduleDisplay(rawMessage.timestamp, () => {
          overlay.showStreamChunk(rawMessage);
        });
        return false;

      case 'SUBTITLE_INTERIM':
        scheduleDisplay(rawMessage.payload.timestamp, () => {
          overlay.showSubtitle({
            ...rawMessage.payload,
            sequenceId: rawMessage.sequenceId,
            utteranceId: rawMessage.utteranceId,
            isFinal: false,
            latencyMs: rawMessage.latencyMs ?? rawMessage.payload.latencyMs,
          });
        });
        return false;

      case 'SUBTITLE_FINAL': {
        const enriched: SubtitlePayload = {
          ...rawMessage.payload,
          id: rawMessage.utteranceId || rawMessage.payload.id,
          sequenceId: rawMessage.sequenceId,
          utteranceId: rawMessage.utteranceId,
          isFinal: true,
          latencyMs: rawMessage.latencyMs ?? rawMessage.payload.latencyMs,
        };
        appendSubtitleHistory(enriched);
        scheduleDisplay(enriched.timestamp, () => {
          overlay.showSubtitle(enriched);
        });
        return false;
      }

      case 'STATUS_UPDATE':
        isCapturing =
          rawMessage.status === 'starting' || rawMessage.status === 'capturing';
        if (!isCapturing) {
          clearScheduledSubtitles();
        }
        syncLookaheadState();
        overlay.showStatus(rawMessage.status, rawMessage.message, rawMessage.error);
        return false;

      case 'SETTINGS_UPDATED':
        activeSettings = mergeUserSettings(rawMessage.settings);
        overlay.applySettings(activeSettings);
        syncLookaheadState();
        return false;

      default:
        return false;
    }
  };

  // Long-lived Port relay with automatic reconnect when the Service Worker wakes.
  let reconnectTimer: number | null = null;
  const connectStreamPort = (): void => {
    try {
      const port = chrome.runtime.connect({ name: SUBTITLE_STREAM_PORT_NAME });
      port.onMessage.addListener((msg: unknown) => {
        handleIncomingMessage(msg);
      });
      port.onDisconnect.addListener(() => {
        if (reconnectTimer !== null) {
          window.clearTimeout(reconnectTimer);
        }
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          connectStreamPort();
        }, 1000);
      });
    } catch {
      // Extension context may be invalidated after reload.
    }
  };
  connectStreamPort();

  chrome.runtime.onMessage.addListener((rawMessage: unknown) => {
    return handleIncomingMessage(rawMessage);
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') {
      return;
    }
    const settingsChange = changes[SETTINGS_STORAGE_KEY];
    if (settingsChange?.newValue) {
      activeSettings = mergeUserSettings(
        settingsChange.newValue as Partial<UserSettings>,
      );
      overlay.applySettings(activeSettings);
      syncLookaheadState();
    }
  });
}

bootstrap();
