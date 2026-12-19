import {
  DEFAULT_USER_SETTINGS,
  SETTINGS_STORAGE_KEY,
  isExtensionMessage,
  type SubtitlePayload,
  type UserSettings,
} from '../types/messages';
import { SubtitleOverlay, mergeUserSettings } from './overlay';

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

  const overlay = new SubtitleOverlay(DEFAULT_USER_SETTINGS);

  void loadInitialSettings().then((settings) => {
    overlay.applySettings(settings);
  });

  chrome.runtime.onMessage.addListener((rawMessage: unknown) => {
    if (!isExtensionMessage(rawMessage)) {
      return false;
    }

    switch (rawMessage.type) {
      case 'SUBTITLE_INTERIM':
        overlay.showSubtitle(rawMessage.payload);
        return false;

      case 'SUBTITLE_FINAL':
        overlay.showSubtitle(rawMessage.payload);
        appendSubtitleHistory(rawMessage.payload);
        return false;

      case 'STATUS_UPDATE':
        overlay.showStatus(rawMessage.status, rawMessage.message, rawMessage.error);
        return false;

      case 'SETTINGS_UPDATED':
        overlay.applySettings(rawMessage.settings);
        return false;

      default:
        return false;
    }
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') {
      return;
    }
    const settingsChange = changes[SETTINGS_STORAGE_KEY];
    if (settingsChange?.newValue) {
      overlay.applySettings(
        mergeUserSettings(settingsChange.newValue as Partial<UserSettings>),
      );
    }
  });
}

bootstrap();
