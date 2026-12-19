import {
  DEFAULT_USER_SETTINGS,
  SETTINGS_STORAGE_KEY,
  isExtensionMessage,
  type CaptureStatus,
  type ExtensionMessage,
  type MessageResponse,
  type StatusUpdateMessage,
  type UserSettings,
} from '../types/messages';

const OFFSCREEN_DOCUMENT_PATH = 'src/offscreen/offscreen.html';
const STATUS_STORAGE_KEY = 'captureStatus';

interface StoredCaptureStatus {
  status: CaptureStatus;
  tabId?: number;
  message?: string;
  error?: string;
}

let activeTabId: number | null = null;
let currentStatus: CaptureStatus = 'idle';
let creatingOffscreen: Promise<void> | null = null;

async function hasOffscreenDocument(): Promise<boolean> {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [offscreenUrl],
  });
  return existingContexts.length > 0;
}

async function ensureOffscreenDocument(): Promise<void> {
  if (await hasOffscreenDocument()) {
    return;
  }

  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }

  creatingOffscreen = chrome.offscreen.createDocument({
    url: OFFSCREEN_DOCUMENT_PATH,
    reasons: [chrome.offscreen.Reason.USER_MEDIA],
    justification:
      'Capture and process tab audio for real-time Japanese-to-Thai live subtitles.',
  });

  try {
    await creatingOffscreen;
  } finally {
    creatingOffscreen = null;
  }
}

async function persistStatus(statusInfo: StoredCaptureStatus): Promise<void> {
  try {
    await chrome.storage.local.set({ [STATUS_STORAGE_KEY]: statusInfo });
  } catch {
    // Ignore transient storage errors.
  }
}

async function closeOffscreenDocument(): Promise<void> {
  if (creatingOffscreen) {
    await creatingOffscreen.catch(() => undefined);
  }
  if (!(await hasOffscreenDocument())) {
    return;
  }
  try {
    await chrome.runtime.sendMessage({
      type: 'STOP_CAPTURE',
      target: 'background',
    } satisfies ExtensionMessage);
  } catch {
    // Offscreen may already be unloading.
  }
  await chrome.offscreen.closeDocument();
}

async function loadUserSettings(): Promise<UserSettings> {
  const stored = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
  const raw = stored[SETTINGS_STORAGE_KEY] as Partial<UserSettings> | undefined;

  return {
    ...DEFAULT_USER_SETTINGS,
    ...raw,
    subtitleStyle: {
      ...DEFAULT_USER_SETTINGS.subtitleStyle,
      ...raw?.subtitleStyle,
    },
    glossary: Array.isArray(raw?.glossary)
      ? raw.glossary
      : DEFAULT_USER_SETTINGS.glossary,
  };
}

function getMediaStreamId(targetTabId: number): Promise<string> {
  return new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId }, (streamId) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        reject(new Error(lastError.message ?? 'Failed to get media stream ID.'));
        return;
      }
      if (!streamId) {
        reject(new Error('chrome.tabCapture.getMediaStreamId returned an empty streamId.'));
        return;
      }
      resolve(streamId);
    });
  });
}

async function resolveTargetTabId(requestedTabId?: number): Promise<number> {
  if (typeof requestedTabId === 'number') {
    return requestedTabId;
  }
  const [activeTab] = await chrome.tabs.query({
    active: true,
    currentWindow: true,
  });
  if (typeof activeTab?.id !== 'number') {
    throw new Error('No active tab found to capture.');
  }
  return activeTab.id;
}

async function safeSendToTab(tabId: number, message: ExtensionMessage): Promise<void> {
  try {
    await chrome.tabs.sendMessage(tabId, message);
  } catch {
    // Content script may not be injected on this tab or the tab may have closed.
  }
}

async function safeSendRuntime(message: ExtensionMessage): Promise<void> {
  try {
    await chrome.runtime.sendMessage(message);
  } catch {
    // No receiving extension page (e.g. popup/options closed).
  }
}

async function broadcastStatus(
  status: CaptureStatus,
  extra?: { tabId?: number; message?: string; error?: string },
): Promise<void> {
  currentStatus = status;
  const resolvedTabId = extra?.tabId ?? activeTabId ?? undefined;
  const statusMsg: StatusUpdateMessage = {
    type: 'STATUS_UPDATE',
    status,
    tabId: resolvedTabId,
    message: extra?.message,
    error: extra?.error,
  };

  await persistStatus({
    status,
    tabId: resolvedTabId,
    message: extra?.message,
    error: extra?.error,
  });

  if (typeof resolvedTabId === 'number') {
    await safeSendToTab(resolvedTabId, statusMsg);
  }
  await safeSendRuntime(statusMsg);
}

async function handleStartCapture(
  requestedTabId?: number,
): Promise<MessageResponse<{ tabId: number; status: CaptureStatus }>> {
  let targetTabId: number | null = null;
  try {
    targetTabId = await resolveTargetTabId(requestedTabId);

    if (activeTabId !== null || (await hasOffscreenDocument())) {
      await closeOffscreenDocument();
      activeTabId = null;
    }

    activeTabId = targetTabId;
    await broadcastStatus('starting', { tabId: targetTabId });

    const streamId = await getMediaStreamId(targetTabId);
    const settings = await loadUserSettings();

    await ensureOffscreenDocument();

    await chrome.runtime.sendMessage({
      type: 'INIT_AUDIO',
      target: 'offscreen',
      streamId,
      tabId: targetTabId,
      settings,
    } satisfies ExtensionMessage);

    // Offscreen will emit 'capturing' once AudioWorklet & provider connect,
    // or 'error' if API key / capture initialization fails.
    return {
      ok: true,
      data: { tabId: targetTabId, status: currentStatus },
    };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    await closeOffscreenDocument().catch(() => undefined);
    const failedTabId = targetTabId ?? activeTabId ?? undefined;
    activeTabId = null;
    await broadcastStatus('error', { tabId: failedTabId, error: errorMessage });
    return { ok: false, error: errorMessage };
  }
}

async function handleStopCapture(): Promise<MessageResponse<{ status: CaptureStatus }>> {
  const previousTabId = activeTabId;
  try {
    await broadcastStatus('stopping', { tabId: previousTabId ?? undefined });
    await closeOffscreenDocument();
    activeTabId = null;
    await broadcastStatus('idle', { tabId: previousTabId ?? undefined });
    return { ok: true, data: { status: currentStatus } };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    activeTabId = null;
    await broadcastStatus('error', {
      tabId: previousTabId ?? undefined,
      error: errorMessage,
    });
    return { ok: false, error: errorMessage };
  }
}

chrome.runtime.onMessage.addListener((rawMessage, _sender, sendResponse) => {
  if (!isExtensionMessage(rawMessage)) {
    return false;
  }

  switch (rawMessage.type) {
    case 'START_CAPTURE': {
      void handleStartCapture(rawMessage.tabId).then(sendResponse);
      return true;
    }

    case 'STOP_CAPTURE': {
      void handleStopCapture().then(sendResponse);
      return true;
    }

    case 'INIT_AUDIO': {
      // Targeted strictly at the offscreen document; service worker ignores it.
      return false;
    }

    case 'SUBTITLE_INTERIM':
    case 'SUBTITLE_FINAL': {
      if (rawMessage.target === 'content') {
        return false;
      }
      if (typeof activeTabId === 'number') {
        void safeSendToTab(activeTabId, {
          ...rawMessage,
          target: 'content',
        });
      }
      return false;
    }

    case 'STATUS_UPDATE': {
      currentStatus = rawMessage.status;
      void persistStatus({
        status: rawMessage.status,
        tabId: rawMessage.tabId ?? activeTabId ?? undefined,
        message: rawMessage.message,
        error: rawMessage.error,
      });
      if (rawMessage.target !== 'content' && typeof activeTabId === 'number') {
        void safeSendToTab(activeTabId, {
          ...rawMessage,
          target: 'content',
        });
      }
      return false;
    }

    case 'SETTINGS_UPDATED': {
      if (typeof activeTabId === 'number' && rawMessage.target !== 'content') {
        void safeSendToTab(activeTabId, {
          ...rawMessage,
          target: 'content',
        });
      }
      if (rawMessage.target !== 'offscreen') {
        void hasOffscreenDocument().then((exists) => {
          if (exists) {
            return safeSendRuntime({
              ...rawMessage,
              target: 'offscreen',
            });
          }
          return undefined;
        });
      }
      return false;
    }

    default: {
      const _exhaustive: never = rawMessage;
      return Boolean(_exhaustive) && false;
    }
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === activeTabId) {
    void handleStopCapture();
  }
});
