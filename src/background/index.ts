import {
  DEFAULT_USER_SETTINGS,
  SETTINGS_STORAGE_KEY,
  SUBTITLE_STREAM_PORT_NAME,
  isExtensionMessage,
  type CaptureStatus,
  type ExtensionMessage,
  type MessageResponse,
  type StatusUpdateMessage,
  type SubtitleFinalMessage,
  type SubtitleInterimMessage,
  type SubtitleStreamChunkMessage,
  type UserSettings,
} from '../types/messages';

type StreamRelayMessage =
  | SubtitleInterimMessage
  | SubtitleFinalMessage
  | SubtitleStreamChunkMessage;
import { WindowFullscreenManager } from './windowFullscreen';

const OFFSCREEN_DOCUMENT_PATH = 'src/offscreen/offscreen.html';
const STATUS_STORAGE_KEY = 'captureStatus';
const ACTIVE_TAB_SESSION_KEY = 'activeCaptureTabId';
const ACTIVE_WINDOW_SESSION_KEY = 'activeCaptureWindowId';

interface StoredCaptureStatus {
  status: CaptureStatus;
  tabId?: number;
  message?: string;
  error?: string;
}

let activeTabId: number | null = null;
let activeWindowId: number | null = null;
let currentStatus: CaptureStatus = 'idle';
let creatingOffscreen: Promise<void> | null = null;

const windowFullscreenManager = new WindowFullscreenManager();

// Long-lived subtitle streaming ports keyed by tabId for low-overhead ordered delivery.
const contentStreamPorts = new Map<number, chrome.runtime.Port>();
const popupStreamPorts = new Set<chrome.runtime.Port>();

function relayStreamToTab(tabId: number, message: StreamRelayMessage): void {
  const port = contentStreamPorts.get(tabId);
  if (port) {
    try {
      port.postMessage({ ...message, target: 'content' });
      return;
    } catch {
      contentStreamPorts.delete(tabId);
    }
  }
  void safeSendToTab(tabId, { ...message, target: 'content' });
}

function relayStreamToPopups(message: StreamRelayMessage): void {
  for (const port of popupStreamPorts) {
    try {
      port.postMessage({ ...message, target: 'popup' });
    } catch {
      popupStreamPorts.delete(port);
    }
  }
}

function handleIncomingStreamMessage(rawMessage: unknown): void {
  if (!isExtensionMessage(rawMessage)) {
    return;
  }
  if (
    rawMessage.type !== 'SUBTITLE_STREAM_CHUNK' &&
    rawMessage.type !== 'SUBTITLE_INTERIM' &&
    rawMessage.type !== 'SUBTITLE_FINAL'
  ) {
    return;
  }
  if (rawMessage.target === 'content') {
    return;
  }

  relayStreamToPopups(rawMessage);

  void getActiveCaptureTarget().then((target) => {
    if (typeof target.tabId === 'number') {
      relayStreamToTab(target.tabId, rawMessage);
    }
  });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== SUBTITLE_STREAM_PORT_NAME) {
    return;
  }

  const tabId = port.sender?.tab?.id;
  if (typeof tabId === 'number') {
    contentStreamPorts.set(tabId, port);
    port.onDisconnect.addListener(() => {
      if (contentStreamPorts.get(tabId) === port) {
        contentStreamPorts.delete(tabId);
      }
    });
    return;
  }

  const senderUrl = port.sender?.url ?? '';
  if (senderUrl.includes('/popup/')) {
    popupStreamPorts.add(port);
    port.onDisconnect.addListener(() => {
      popupStreamPorts.delete(port);
    });
    return;
  }

  // Offscreen (or extension producer) port forwarding ordered subtitle chunks.
  port.onMessage.addListener((rawMessage: unknown) => {
    handleIncomingStreamMessage(rawMessage);
  });
});

async function saveActiveCaptureTarget(
  tabId: number | null,
  windowId: number | null,
): Promise<void> {
  activeTabId = tabId;
  activeWindowId = windowId;
  try {
    if (tabId === null && windowId === null) {
      await chrome.storage.session.remove([
        ACTIVE_TAB_SESSION_KEY,
        ACTIVE_WINDOW_SESSION_KEY,
      ]);
      return;
    }
    const items: Record<string, number> = {};
    if (typeof tabId === 'number') {
      items[ACTIVE_TAB_SESSION_KEY] = tabId;
    }
    if (typeof windowId === 'number') {
      items[ACTIVE_WINDOW_SESSION_KEY] = windowId;
    }
    await chrome.storage.session.set(items);
  } catch {
    // Ignore transient session storage errors.
  }
}

async function getActiveCaptureTarget(): Promise<{
  tabId: number | null;
  windowId: number | null;
}> {
  if (typeof activeTabId === 'number') {
    return { tabId: activeTabId, windowId: activeWindowId };
  }
  try {
    const stored = await chrome.storage.session.get([
      ACTIVE_TAB_SESSION_KEY,
      ACTIVE_WINDOW_SESSION_KEY,
    ]);
    const tabId =
      typeof stored[ACTIVE_TAB_SESSION_KEY] === 'number'
        ? stored[ACTIVE_TAB_SESSION_KEY]
        : null;
    const windowId =
      typeof stored[ACTIVE_WINDOW_SESSION_KEY] === 'number'
        ? stored[ACTIVE_WINDOW_SESSION_KEY]
        : null;
    activeTabId = tabId;
    activeWindowId = windowId;
    return { tabId, windowId };
  } catch {
    return { tabId: null, windowId: null };
  }
}

async function resolveWindowIdForTab(
  tabId: number,
  fallbackWindowId?: number,
): Promise<number | null> {
  if (typeof fallbackWindowId === 'number') {
    return fallbackWindowId;
  }
  try {
    const tab = await chrome.tabs.get(tabId);
    return typeof tab.windowId === 'number' ? tab.windowId : null;
  } catch {
    const target = await getActiveCaptureTarget();
    return target.tabId === tabId ? target.windowId : null;
  }
}

async function handleCapturedTabFullscreen(
  tabId: number,
  isFullscreen: boolean,
  knownWindowId?: number,
): Promise<void> {
  const target = await getActiveCaptureTarget();
  if (target.tabId !== tabId) {
    return;
  }

  const windowId = await resolveWindowIdForTab(tabId, knownWindowId ?? target.windowId ?? undefined);
  if (typeof windowId !== 'number') {
    return;
  }

  if (target.windowId !== windowId) {
    await saveActiveCaptureTarget(tabId, windowId);
  }

  await windowFullscreenManager.handleFullscreenChange(windowId, isFullscreen);
}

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
      await windowFullscreenManager.restoreAllSavedWindows().catch(() => undefined);
      await saveActiveCaptureTarget(null, null);
    }

    const targetWindowId = await resolveWindowIdForTab(targetTabId);
    await saveActiveCaptureTarget(targetTabId, targetWindowId);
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
    await windowFullscreenManager.restoreAllSavedWindows().catch(() => undefined);
    const failedTabId = targetTabId ?? activeTabId ?? undefined;
    await saveActiveCaptureTarget(null, null);
    await broadcastStatus('error', { tabId: failedTabId, error: errorMessage });
    return { ok: false, error: errorMessage };
  }
}

async function handleStopCapture(): Promise<MessageResponse<{ status: CaptureStatus }>> {
  const previousTarget = await getActiveCaptureTarget();
  const previousTabId = previousTarget.tabId;
  try {
    await broadcastStatus('stopping', { tabId: previousTabId ?? undefined });
    await closeOffscreenDocument();
    if (typeof previousTarget.windowId === 'number') {
      await windowFullscreenManager
        .restoreWindow(previousTarget.windowId)
        .catch(() => undefined);
    }
    await windowFullscreenManager.restoreAllSavedWindows().catch(() => undefined);
    await saveActiveCaptureTarget(null, null);
    await broadcastStatus('idle', { tabId: previousTabId ?? undefined });
    return { ok: true, data: { status: currentStatus } };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    await windowFullscreenManager.restoreAllSavedWindows().catch(() => undefined);
    await saveActiveCaptureTarget(null, null);
    await broadcastStatus('error', {
      tabId: previousTabId ?? undefined,
      error: errorMessage,
    });
    return { ok: false, error: errorMessage };
  }
}

chrome.runtime.onMessage.addListener((rawMessage, sender, sendResponse) => {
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

    case 'SUBTITLE_STREAM_CHUNK':
    case 'SUBTITLE_INTERIM':
    case 'SUBTITLE_FINAL': {
      handleIncomingStreamMessage(rawMessage);
      return false;
    }

    case 'STATUS_UPDATE': {
      currentStatus = rawMessage.status;
      void getActiveCaptureTarget().then((target) => {
        const resolvedTabId = rawMessage.tabId ?? target.tabId ?? undefined;
        void persistStatus({
          status: rawMessage.status,
          tabId: resolvedTabId,
          message: rawMessage.message,
          error: rawMessage.error,
        });
        if (rawMessage.target !== 'content' && typeof resolvedTabId === 'number') {
          return safeSendToTab(resolvedTabId, {
            ...rawMessage,
            target: 'content',
          });
        }
        return undefined;
      });
      return false;
    }

    case 'SETTINGS_UPDATED': {
      if (rawMessage.target !== 'content') {
        void getActiveCaptureTarget().then((target) => {
          if (typeof target.tabId === 'number') {
            return safeSendToTab(target.tabId, {
              ...rawMessage,
              target: 'content',
            });
          }
          return undefined;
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

    case 'VIDEO_FULLSCREEN_CHANGED': {
      const tabId = sender.tab?.id;
      if (typeof tabId === 'number') {
        void handleCapturedTabFullscreen(
          tabId,
          rawMessage.payload.isFullscreen,
          sender.tab?.windowId,
        );
      }
      return false;
    }

    default: {
      const _exhaustive: never = rawMessage;
      return Boolean(_exhaustive) && false;
    }
  }
});

chrome.tabCapture.onStatusChanged.addListener((info) => {
  if (typeof info.tabId !== 'number' || typeof info.fullscreen !== 'boolean') {
    return;
  }
  void handleCapturedTabFullscreen(info.tabId, info.fullscreen);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  contentStreamPorts.delete(tabId);
  void getActiveCaptureTarget().then((target) => {
    if (tabId === target.tabId) {
      void handleStopCapture();
    }
  });
});
