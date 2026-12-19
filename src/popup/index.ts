import {
  DEFAULT_USER_SETTINGS,
  SETTINGS_STORAGE_KEY,
  SUBTITLE_STREAM_PORT_NAME,
  isExtensionMessage,
  type CaptureStatus,
  type MessageResponse,
  type SettingsUpdatedMessage,
  type SubtitlePayload,
  type UserSettings,
} from '../types/messages';
import { exportSubtitlesToSrt } from './srtExporter';

const HISTORY_STORAGE_KEY = 'subtitleHistory';
const STATUS_STORAGE_KEY = 'captureStatus';
const EPOCH_MS_THRESHOLD = 1_000_000_000_000;

interface StoredCaptureStatus {
  status: CaptureStatus;
  tabId?: number;
  message?: string;
  error?: string;
}

function mergeSettings(raw: Partial<UserSettings> | undefined): UserSettings {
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

function getElement<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Popup element not found: #${id}`);
  }
  return el as T;
}

const statusBadge = getElement<HTMLSpanElement>('status-badge');
const statusBadgeText = getElement<HTMLSpanElement>('status-badge-text');
const ttftPill = getElement<HTMLSpanElement>('ttft-pill');
const latencyPill = getElement<HTMLSpanElement>('latency-pill');
const statusMessageEl = getElement<HTMLParagraphElement>('status-message');
const apiKeyWarning = getElement<HTMLDivElement>('api-key-warning');
const startBtn = getElement<HTMLButtonElement>('start-btn');
const stopBtn = getElement<HTMLButtonElement>('stop-btn');
const dualSubToggle = getElement<HTMLInputElement>('dual-sub-toggle');
const historyCountEl = getElement<HTMLSpanElement>('history-count');
const exportSrtBtn = getElement<HTMLButtonElement>('export-srt-btn');
const clearHistoryBtn = getElement<HTMLButtonElement>('clear-history-btn');
const feedbackEl = getElement<HTMLParagraphElement>('feedback-message');
const providerMetaEl = getElement<HTMLSpanElement>('provider-meta');
const openOptionsBtn = getElement<HTMLButtonElement>('open-options-btn');
const warningOptionsBtn = getElement<HTMLButtonElement>('warning-options-btn');
const footerOptionsBtn = getElement<HTMLButtonElement>('footer-options-btn');

let currentSettings: UserSettings = DEFAULT_USER_SETTINGS;
let currentHistory: SubtitlePayload[] = [];
let feedbackTimer: number | null = null;

function statusLabel(status: CaptureStatus): string {
  switch (status) {
    case 'starting':
      return 'Starting...';
    case 'capturing':
      return 'Live';
    case 'stopping':
      return 'Stopping...';
    case 'error':
      return 'Error';
    default:
      return 'Idle';
  }
}

function renderLatency(latencyMs?: number, ttftMs?: number): void {
  if (typeof ttftMs === 'number' && Number.isFinite(ttftMs) && ttftMs >= 0) {
    ttftPill.textContent = `TTFT: ~${Math.round(ttftMs)}ms`;
    ttftPill.classList.remove('hidden');
  } else if (ttftMs === undefined && latencyMs === undefined) {
    ttftPill.textContent = '';
    ttftPill.classList.add('hidden');
  }

  if (typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs >= 0) {
    latencyPill.textContent = `~${Math.round(latencyMs)}ms`;
    latencyPill.classList.remove('hidden');
  } else if (latencyMs === undefined && ttftMs === undefined) {
    latencyPill.textContent = '';
    latencyPill.classList.add('hidden');
  }
}

function renderStatus(
  status: CaptureStatus,
  message?: string,
  error?: string,
): void {
  statusBadge.dataset.status = status;
  statusBadgeText.textContent = statusLabel(status);
  if (status === 'idle' || status === 'stopping') {
    renderLatency(undefined, undefined);
  }

  const text = status === 'error' ? error || message || 'Unknown error' : message || '';
  if (text) {
    statusMessageEl.textContent = text;
    statusMessageEl.classList.toggle('is-error', status === 'error');
    statusMessageEl.classList.remove('hidden');
  } else {
    statusMessageEl.textContent = '';
    statusMessageEl.classList.add('hidden');
  }

  const isBusy = status === 'starting' || status === 'stopping';
  const isCapturing = status === 'capturing';
  startBtn.disabled = isBusy || isCapturing;
  stopBtn.classList.toggle('is-danger', isCapturing || status === 'starting');
}

function renderSettings(settings: UserSettings): void {
  currentSettings = settings;
  dualSubToggle.checked = settings.dualSub;
  const profileLabel = (settings.syncProfile ?? 'balanced').toUpperCase();
  const delaySec =
    settings.lookaheadDelayMs > 0
      ? ` · SYNC +${Math.round(settings.lookaheadDelayMs / 1000)}s`
      : '';
  providerMetaEl.textContent = `${settings.provider.toUpperCase()} · ${settings.sourceLang.toUpperCase()} → ${settings.targetLang.toUpperCase()} · ${profileLabel}${delaySec}`;

  const needsApiKey =
    settings.provider !== 'custom' && settings.apiKey.trim().length === 0;
  apiKeyWarning.classList.toggle('hidden', !needsApiKey);
}

function getFinalizedHistory(): SubtitlePayload[] {
  return currentHistory.filter(
    (cue) =>
      cue.isFinal !== false &&
      (cue.sourceText.trim().length > 0 || cue.translatedText.trim().length > 0),
  );
}

function renderHistory(history: SubtitlePayload[]): void {
  currentHistory = history;
  const finalCount = getFinalizedHistory().length;
  historyCountEl.textContent = finalCount === 1 ? '1 cue' : `${finalCount} cues`;
  exportSrtBtn.disabled = finalCount === 0;
  clearHistoryBtn.disabled = history.length === 0;
}

function showFeedback(text: string, isError = false): void {
  if (feedbackTimer !== null) {
    window.clearTimeout(feedbackTimer);
    feedbackTimer = null;
  }
  feedbackEl.textContent = text;
  feedbackEl.classList.toggle('is-error', isError);
  feedbackEl.classList.remove('hidden');

  feedbackTimer = window.setTimeout(() => {
    feedbackEl.classList.add('hidden');
    feedbackTimer = null;
  }, 3000);
}

function normalizeForDownload(cues: readonly SubtitlePayload[]): SubtitlePayload[] {
  if (cues.length === 0) {
    return [];
  }
  const minTs = Math.min(...cues.map((cue) => cue.timestamp));
  if (minTs < EPOCH_MS_THRESHOLD) {
    return [...cues];
  }
  return cues.map((cue) => ({
    ...cue,
    timestamp: Math.max(0, cue.timestamp - minTs),
  }));
}

function buildSrtFilename(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const datePart = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const timePart = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `livesub-${datePart}-${timePart}.srt`;
}

function triggerDownload(content: string, filename: string): void {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function loadState(): Promise<void> {
  const stored = await chrome.storage.local.get([
    SETTINGS_STORAGE_KEY,
    HISTORY_STORAGE_KEY,
    STATUS_STORAGE_KEY,
  ]);
  const rawSettings = stored[SETTINGS_STORAGE_KEY] as
    | Partial<UserSettings>
    | undefined;
  renderSettings(mergeSettings(rawSettings));

  const rawHistory = stored[HISTORY_STORAGE_KEY];
  const parsedHistory: SubtitlePayload[] = Array.isArray(rawHistory)
    ? rawHistory.filter(
        (item): item is SubtitlePayload =>
          typeof item === 'object' && item !== null && 'id' in item,
      )
    : [];
  renderHistory(parsedHistory);

  const rawStatus = stored[STATUS_STORAGE_KEY] as
    | Partial<StoredCaptureStatus>
    | undefined;
  if (rawStatus?.status) {
    renderStatus(rawStatus.status, rawStatus.message, rawStatus.error);
  }
}

function openOptions(): void {
  void chrome.runtime.openOptionsPage();
}

async function handleStart(): Promise<void> {
  startBtn.disabled = true;
  renderStatus('starting');
  try {
    const response = (await chrome.runtime.sendMessage({
      type: 'START_CAPTURE',
      target: 'background',
    })) as MessageResponse<{ tabId: number; status: CaptureStatus }> | undefined;

    if (response && !response.ok) {
      renderStatus('error', undefined, response.error || 'Failed to start capture.');
      return;
    }
    if (response?.data?.status) {
      renderStatus(response.data.status);
    }
  } catch (err) {
    renderStatus(
      'error',
      undefined,
      err instanceof Error ? err.message : 'Failed to reach background worker.',
    );
  }
}

async function handleStop(): Promise<void> {
  stopBtn.disabled = true;
  renderStatus('stopping');
  try {
    const response = (await chrome.runtime.sendMessage({
      type: 'STOP_CAPTURE',
      target: 'background',
    })) as MessageResponse<{ status: CaptureStatus }> | undefined;

    if (response && !response.ok) {
      renderStatus('error', undefined, response.error || 'Failed to stop capture.');
      return;
    }
    renderStatus(response?.data?.status ?? 'idle');
  } catch (err) {
    renderStatus(
      'error',
      undefined,
      err instanceof Error ? err.message : 'Failed to stop capture.',
    );
  } finally {
    stopBtn.disabled = false;
  }
}

async function handleDualSubChange(): Promise<void> {
  const nextSettings: UserSettings = {
    ...currentSettings,
    dualSub: dualSubToggle.checked,
  };
  await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: nextSettings });
  renderSettings(nextSettings);

  const msg: SettingsUpdatedMessage = {
    type: 'SETTINGS_UPDATED',
    settings: nextSettings,
  };
  await chrome.runtime.sendMessage(msg).catch(() => undefined);
}

async function handleExportSrt(): Promise<void> {
  const stored = await chrome.storage.local.get(HISTORY_STORAGE_KEY);
  const rawHistory = stored[HISTORY_STORAGE_KEY];
  const history: SubtitlePayload[] = Array.isArray(rawHistory)
    ? rawHistory.filter(
        (item): item is SubtitlePayload =>
          typeof item === 'object' && item !== null && 'id' in item,
      )
    : [];
  renderHistory(history);

  const finalized = getFinalizedHistory();
  if (finalized.length === 0) {
    showFeedback('No finalized subtitles to export yet.', true);
    return;
  }

  const srt = exportSubtitlesToSrt(normalizeForDownload(finalized), {
    dualSub: currentSettings.dualSub,
  });
  if (!srt) {
    showFeedback('No finalized subtitles to export yet.', true);
    return;
  }

  triggerDownload(`${srt}\n`, buildSrtFilename());
  showFeedback(`Exported ${finalized.length} cues to .srt`);
}

async function handleClearHistory(): Promise<void> {
  await chrome.storage.local.set({ [HISTORY_STORAGE_KEY]: [] });
  renderHistory([]);
  showFeedback('History cleared.');
}

startBtn.addEventListener('click', () => {
  void handleStart();
});
stopBtn.addEventListener('click', () => {
  void handleStop();
});
dualSubToggle.addEventListener('change', () => {
  void handleDualSubChange();
});
exportSrtBtn.addEventListener('click', () => {
  void handleExportSrt();
});
clearHistoryBtn.addEventListener('click', () => {
  void handleClearHistory();
});
openOptionsBtn.addEventListener('click', openOptions);
warningOptionsBtn.addEventListener('click', openOptions);
footerOptionsBtn.addEventListener('click', openOptions);

function handleRuntimeMessage(rawMessage: unknown): boolean {
  if (!isExtensionMessage(rawMessage)) {
    return false;
  }
  if (rawMessage.type === 'STATUS_UPDATE') {
    renderStatus(rawMessage.status, rawMessage.message, rawMessage.error);
  } else if (rawMessage.type === 'SETTINGS_UPDATED') {
    renderSettings(mergeSettings(rawMessage.settings));
  } else if (rawMessage.type === 'SUBTITLE_STREAM_CHUNK') {
    renderLatency(rawMessage.totalLatencyMs, rawMessage.ttftMs);
  } else if (
    rawMessage.type === 'SUBTITLE_INTERIM' ||
    rawMessage.type === 'SUBTITLE_FINAL'
  ) {
    const latency =
      rawMessage.totalLatencyMs ??
      rawMessage.latencyMs ??
      rawMessage.payload.latencyMs;
    renderLatency(latency, rawMessage.ttftMs);
  }
  return false;
}

try {
  const popupPort = chrome.runtime.connect({ name: SUBTITLE_STREAM_PORT_NAME });
  popupPort.onMessage.addListener((msg: unknown) => {
    handleRuntimeMessage(msg);
  });
} catch {
  // Fallback to runtime.onMessage only.
}

chrome.runtime.onMessage.addListener(handleRuntimeMessage);

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') {
    return;
  }
  if (changes[SETTINGS_STORAGE_KEY]?.newValue) {
    renderSettings(
      mergeSettings(changes[SETTINGS_STORAGE_KEY].newValue as Partial<UserSettings>),
    );
  }
  if (changes[HISTORY_STORAGE_KEY]) {
    const nextRaw = changes[HISTORY_STORAGE_KEY].newValue;
    const nextHistory: SubtitlePayload[] = Array.isArray(nextRaw)
      ? nextRaw.filter(
          (item): item is SubtitlePayload =>
            typeof item === 'object' && item !== null && 'id' in item,
        )
      : [];
    renderHistory(nextHistory);
  }
  if (changes[STATUS_STORAGE_KEY]?.newValue) {
    const nextStatus = changes[STATUS_STORAGE_KEY]
      .newValue as Partial<StoredCaptureStatus>;
    if (nextStatus.status) {
      renderStatus(nextStatus.status, nextStatus.message, nextStatus.error);
    }
  }
});

void loadState();
