import {
  DEFAULT_USER_SETTINGS,
  type CaptureStatus,
  type SubtitlePayload,
  type SubtitleStreamChunkMessage,
  type SubtitleStyle,
  type UserSettings,
} from '../types/messages';
import { StreamRevisionGuard } from '../services/sseParser';
import {
  AdaptiveRevealQueue,
  computeSpeechPaceMs,
  countVisibleWords,
  type AdaptiveRevealSnapshot,
} from './wordSegmenter';

const HOST_ELEMENT_ID = 'livesub-jp-th-host';
const AUTO_CLEAR_MS = 4500;
const STATUS_AUTO_HIDE_MS = 4000;
const VIEWPORT_MARGIN_PX = 8;

interface DocumentWithWebkitFullscreen extends Document {
  webkitFullscreenElement?: Element | null;
}

interface PopoverCapableElement {
  popover?: string | null;
  showPopover?: () => void;
  hidePopover?: () => void;
}

const NON_CONTAINER_FULLSCREEN_TAGS = new Set([
  'VIDEO',
  'IFRAME',
  'CANVAS',
  'IMG',
  'EMBED',
  'OBJECT',
  'AUDIO',
]);

const OVERLAY_STYLES = `
  :host {
    all: initial;
    position: fixed !important;
    inset: 0 !important;
    width: 100% !important;
    height: 100% !important;
    max-width: none !important;
    max-height: none !important;
    margin: 0 !important;
    padding: 0 !important;
    border: 0 !important;
    background: transparent !important;
    overflow: visible !important;
    pointer-events: none !important;
    z-index: 2147483647 !important;
    font-family: 'Noto Sans Thai', 'Noto Sans Devanagari', 'Nirmala UI',
      'Noto Sans JP', 'Sarabun', 'Hiragino Sans', 'Yu Gothic', system-ui,
      -apple-system, BlinkMacSystemFont, sans-serif;
    box-sizing: border-box;
    user-select: none;
    -webkit-font-smoothing: antialiased;
  }

  :host::backdrop {
    background: transparent !important;
    pointer-events: none !important;
  }

  .layer {
    position: relative;
    width: 100%;
    height: 100%;
    pointer-events: none;
    overflow: hidden;
  }

  .status-pill {
    position: fixed;
    top: 16px;
    left: 50%;
    transform: translateX(-50%);
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 6px 14px;
    border-radius: 999px;
    background: rgba(15, 23, 42, 0.88);
    color: #f8fafc;
    border: 1px solid rgba(148, 163, 184, 0.28);
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.35);
    font-size: 13px;
    font-weight: 500;
    line-height: 1.3;
    max-width: min(86vw, 560px);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    opacity: 0;
    visibility: hidden;
    transition: opacity 180ms ease, visibility 180ms ease;
    pointer-events: none;
  }

  .status-pill[data-visible="true"] {
    opacity: 1;
    visibility: visible;
  }

  .status-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    flex-shrink: 0;
    background: #94a3b8;
  }

  .status-pill[data-status="starting"] .status-dot,
  .status-pill[data-status="stopping"] .status-dot {
    background: #f59e0b;
  }

  .status-pill[data-status="capturing"] .status-dot {
    background: #22c55e;
  }

  .status-pill[data-status="error"] .status-dot {
    background: #ef4444;
  }

  .status-pill[data-status="error"] {
    border-color: rgba(239, 68, 68, 0.55);
    color: #fee2e2;
  }

  .subtitle-anchor {
    position: fixed;
    left: 50%;
    display: flex;
    justify-content: center;
    align-items: flex-end;
    max-width: min(92vw, 1100px);
    pointer-events: none;
    will-change: transform;
  }

  .subtitle-box {
    pointer-events: none;
    cursor: grab;
    touch-action: none;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: flex-end;
    gap: 0.2em;
    min-width: 180px;
    min-height: 2.9em;
    padding: 0.42em 0.85em;
    border-radius: 10px;
    text-align: center;
    word-break: break-word;
    overflow-wrap: anywhere;
    box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35);
    border: 1px solid rgba(255, 255, 255, 0.08);
    transition: opacity 220ms ease, border-color 180ms ease;
    opacity: 0;
    visibility: hidden;
    text-shadow:
      0 1px 3px rgba(0, 0, 0, 0.88),
      0 0 8px rgba(0, 0, 0, 0.55);
  }

  .subtitle-box[data-visible="true"] {
    visibility: visible;
    pointer-events: auto;
  }

  .subtitle-box[data-state="final"][data-visible="true"] {
    opacity: 1;
    border-color: rgba(255, 255, 255, 0.14);
  }

  .subtitle-box[data-state="interim"][data-visible="true"] {
    opacity: 0.84;
    border-color: rgba(255, 255, 255, 0.24);
  }

  .subtitle-box[data-dragging="true"] {
    cursor: grabbing;
    border-color: rgba(56, 189, 248, 0.75);
  }

  .sub-source {
    font-size: 0.76em;
    font-weight: 400;
    line-height: 1.35;
    min-height: 1.35em;
    opacity: 0.92;
  }

  .sub-target {
    font-size: 1em;
    font-weight: 600;
    line-height: 1.38;
    min-height: 1.38em;
  }

  .word-committed {
    opacity: 1;
  }

  .word-active {
    display: inline;
    animation: word-fade-in 140ms ease-out forwards;
  }

  @keyframes word-fade-in {
    from {
      opacity: 0.55;
    }
    to {
      opacity: 1;
    }
  }

  .stream-cursor {
    display: inline-block;
    width: 0.42em;
    height: 0.42em;
    margin-left: 0.28em;
    border-radius: 50%;
    background: #38bdf8;
    vertical-align: middle;
    animation: cursor-blink 850ms ease-in-out infinite;
  }

  @keyframes cursor-blink {
    0%, 100% {
      opacity: 1;
    }
    50% {
      opacity: 0.2;
    }
  }

  .subtitle-box[data-state="interim"] .sub-source,
  .subtitle-box[data-state="interim"] .sub-target {
    font-style: italic;
  }

  .hidden {
    display: none;
  }
`;

export function mergeUserSettings(raw: Partial<UserSettings> | undefined): UserSettings {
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

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function hexToRgba(color: string, opacity: number): string {
  const safeOpacity = clamp(Number.isFinite(opacity) ? opacity : 0.65, 0, 1);
  const trimmed = color.trim();
  const shortMatch = /^#([0-9a-f]{3})$/i.exec(trimmed);
  if (shortMatch) {
    const hex = shortMatch[1];
    const r = Number.parseInt(hex[0] + hex[0], 16);
    const g = Number.parseInt(hex[1] + hex[1], 16);
    const b = Number.parseInt(hex[2] + hex[2], 16);
    return `rgba(${r}, ${g}, ${b}, ${safeOpacity})`;
  }
  const fullMatch = /^#([0-9a-f]{6})$/i.exec(trimmed);
  if (fullMatch) {
    const hex = fullMatch[1];
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${safeOpacity})`;
  }
  return trimmed || `rgba(0, 0, 0, ${safeOpacity})`;
}

export class SubtitleOverlay {
  private readonly host: HTMLDivElement;
  private readonly shadow: ShadowRoot;
  private readonly anchor: HTMLDivElement;
  private readonly box: HTMLDivElement;
  private readonly sourceLine: HTMLDivElement;
  private readonly sourceCommitted: HTMLSpanElement;
  private readonly sourceActive: HTMLSpanElement;
  private readonly targetLine: HTMLDivElement;
  private readonly targetCommitted: HTMLSpanElement;
  private readonly targetActive: HTMLSpanElement;
  private readonly streamCursor: HTMLSpanElement;
  private readonly statusPill: HTMLDivElement;
  private readonly statusText: HTMLSpanElement;

  private settings: UserSettings;
  private currentSubtitle: SubtitlePayload | null = null;
  private currentUtteranceId: string | null = null;
  private lastSequenceId = 0;
  private isCurrentlyStreaming = false;
  private readonly streamGuard = new StreamRevisionGuard();
  private readonly sourceRevealQueue = new AdaptiveRevealQueue({
    stepIntervalMs: 140,
    catchUpThreshold: 6,
    catchUpBatchSize: 3,
  });
  private readonly targetRevealQueue = new AdaptiveRevealQueue({
    stepIntervalMs: 140,
    catchUpThreshold: 6,
    catchUpBatchSize: 3,
  });
  private revealRafId: number | null = null;
  private hideSubtitleTimer: number | null = null;
  private hideStatusTimer: number | null = null;
  private layoutRafId: number | null = null;
  private popoverActive = false;

  private offsetX = 0;
  private offsetY = 0;
  private isDragging = false;
  private dragPointerId: number | null = null;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragOriginOffsetX = 0;
  private dragOriginOffsetY = 0;

  private readonly onFullscreenChangeBound: () => void;
  private readonly onNavigationBound: () => void;
  private readonly onResizeBound: () => void;
  private readonly onPointerDownBound: (event: PointerEvent) => void;
  private readonly onPointerMoveBound: (event: PointerEvent) => void;
  private readonly onPointerUpBound: (event: PointerEvent) => void;
  private readonly onDoubleClickBound: () => void;

  constructor(initialSettings: UserSettings = DEFAULT_USER_SETTINGS) {
    this.settings = mergeUserSettings(initialSettings);

    const existing = document.getElementById(HOST_ELEMENT_ID);
    if (existing) {
      existing.remove();
    }

    this.host = document.createElement('div');
    this.host.id = HOST_ELEMENT_ID;
    this.host.setAttribute('aria-live', 'polite');

    this.shadow = this.host.attachShadow({ mode: 'open' });

    const styleEl = document.createElement('style');
    styleEl.textContent = OVERLAY_STYLES;

    const layer = document.createElement('div');
    layer.className = 'layer';

    this.statusPill = document.createElement('div');
    this.statusPill.className = 'status-pill';
    this.statusPill.dataset.visible = 'false';
    const statusDot = document.createElement('span');
    statusDot.className = 'status-dot';
    this.statusText = document.createElement('span');
    this.statusPill.append(statusDot, this.statusText);

    this.anchor = document.createElement('div');
    this.anchor.className = 'subtitle-anchor';

    this.box = document.createElement('div');
    this.box.className = 'subtitle-box';
    this.box.dataset.visible = 'false';
    this.box.dataset.state = 'final';
    this.box.title = 'Drag to reposition · Double-click to reset';

    this.sourceLine = document.createElement('div');
    this.sourceLine.className = 'sub-source';
    this.sourceCommitted = document.createElement('span');
    this.sourceCommitted.className = 'word-committed';
    this.sourceActive = document.createElement('span');
    this.sourceActive.className = 'active-slot';
    this.sourceLine.append(this.sourceCommitted, this.sourceActive);

    this.targetLine = document.createElement('div');
    this.targetLine.className = 'sub-target';
    this.targetCommitted = document.createElement('span');
    this.targetCommitted.className = 'word-committed';
    this.targetActive = document.createElement('span');
    this.targetActive.className = 'active-slot';
    this.streamCursor = document.createElement('span');
    this.streamCursor.className = 'stream-cursor hidden';
    this.targetLine.append(this.targetCommitted, this.targetActive, this.streamCursor);

    this.box.append(this.sourceLine, this.targetLine);
    this.anchor.append(this.box);
    layer.append(this.statusPill, this.anchor);
    this.shadow.append(styleEl, layer);

    this.onFullscreenChangeBound = () => {
      this.syncMountParent();
      this.applyAnchorTransform();
      // Chrome finishes updating fullscreen element geometry on the next animation frame.
      this.scheduleLayoutSync();
    };
    this.onNavigationBound = () => {
      this.syncMountParent();
      this.scheduleLayoutSync();
    };
    this.onResizeBound = () => {
      this.applyAnchorTransform();
    };
    this.onPointerDownBound = (event) => this.handlePointerDown(event);
    this.onPointerMoveBound = (event) => this.handlePointerMove(event);
    this.onPointerUpBound = (event) => this.handlePointerUp(event);
    this.onDoubleClickBound = () => {
      this.offsetX = 0;
      this.offsetY = 0;
      this.applyAnchorTransform();
    };

    this.attachEvents();
    this.syncMountParent();
    this.applySettings(this.settings);
  }

  private getFullscreenElement(): Element | null {
    const doc = document as DocumentWithWebkitFullscreen;
    return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
  }

  private isNonContainerFullscreen(el: Element | null): boolean {
    if (!el) {
      return false;
    }
    return NON_CONTAINER_FULLSCREEN_TAGS.has(el.tagName.toUpperCase());
  }

  private hideTopLayerPopover(): void {
    if (!this.popoverActive) {
      return;
    }
    const popoverHost = this.host as unknown as PopoverCapableElement;
    try {
      if (typeof popoverHost.hidePopover === 'function') {
        popoverHost.hidePopover();
      }
    } catch {
      // Ignore if popover is not open or unsupported.
    }
    this.host.removeAttribute('popover');
    this.popoverActive = false;
  }

  private promoteTopLayerPopover(): void {
    const popoverHost = this.host as unknown as PopoverCapableElement;
    if (typeof popoverHost.showPopover !== 'function') {
      return;
    }
    try {
      if (this.popoverActive && typeof popoverHost.hidePopover === 'function') {
        popoverHost.hidePopover();
      }
      this.host.setAttribute('popover', 'manual');
      popoverHost.showPopover();
      this.popoverActive = true;
    } catch {
      this.host.removeAttribute('popover');
      this.popoverActive = false;
    }
  }

  private scheduleLayoutSync(): void {
    if (this.layoutRafId !== null) {
      window.cancelAnimationFrame(this.layoutRafId);
    }
    this.layoutRafId = window.requestAnimationFrame(() => {
      this.layoutRafId = null;
      this.syncMountParent();
      this.applyAnchorTransform();
    });
  }

  private syncMountParent(): void {
    const fsEl = this.getFullscreenElement();
    const fallbackRoot = document.body ?? document.documentElement;

    if (fsEl && !this.isNonContainerFullscreen(fsEl)) {
      this.hideTopLayerPopover();
      if (this.host.parentElement !== fsEl || !this.host.isConnected) {
        fsEl.appendChild(this.host);
      }
      return;
    }

    if (!fallbackRoot) {
      return;
    }

    if (this.host.parentElement !== fallbackRoot || !this.host.isConnected) {
      fallbackRoot.appendChild(this.host);
    }

    // When a site calls video.requestFullscreen() directly, children inside <video>
    // are hidden by the browser. Promote the host via top-layer Popover API instead.
    if (fsEl && this.isNonContainerFullscreen(fsEl)) {
      this.promoteTopLayerPopover();
    } else {
      this.hideTopLayerPopover();
    }
  }

  private attachEvents(): void {
    document.addEventListener('fullscreenchange', this.onFullscreenChangeBound);
    document.addEventListener('webkitfullscreenchange', this.onFullscreenChangeBound);
    document.addEventListener('yt-navigate-finish', this.onNavigationBound);
    window.addEventListener('popstate', this.onNavigationBound);
    window.addEventListener('resize', this.onResizeBound);

    this.box.addEventListener('pointerdown', this.onPointerDownBound);
    this.box.addEventListener('pointermove', this.onPointerMoveBound);
    this.box.addEventListener('pointerup', this.onPointerUpBound);
    this.box.addEventListener('pointercancel', this.onPointerUpBound);
    this.box.addEventListener('dblclick', this.onDoubleClickBound);
  }

  public destroy(): void {
    this.clearHideSubtitleTimer();
    this.clearHideStatusTimer();
    this.stopRevealLoop();
    if (this.layoutRafId !== null) {
      window.cancelAnimationFrame(this.layoutRafId);
      this.layoutRafId = null;
    }
    this.hideTopLayerPopover();
    document.removeEventListener('fullscreenchange', this.onFullscreenChangeBound);
    document.removeEventListener('webkitfullscreenchange', this.onFullscreenChangeBound);
    document.removeEventListener('yt-navigate-finish', this.onNavigationBound);
    window.removeEventListener('popstate', this.onNavigationBound);
    window.removeEventListener('resize', this.onResizeBound);

    this.box.removeEventListener('pointerdown', this.onPointerDownBound);
    this.box.removeEventListener('pointermove', this.onPointerMoveBound);
    this.box.removeEventListener('pointerup', this.onPointerUpBound);
    this.box.removeEventListener('pointercancel', this.onPointerUpBound);
    this.box.removeEventListener('dblclick', this.onDoubleClickBound);

    this.host.remove();
  }

  public applySettings(nextSettings: UserSettings): void {
    this.settings = mergeUserSettings(nextSettings);
    this.applyStyle(this.settings.subtitleStyle);
    if (this.currentSubtitle && this.revealRafId === null) {
      this.renderSubtitleContent(this.currentSubtitle);
    }
    this.updateStreamingCursor();
    this.applyAnchorTransform();
  }

  private applyStyle(style: SubtitleStyle): void {
    const fontSize = clamp(Number.isFinite(style.fontSize) ? style.fontSize : 24, 12, 72);
    const offset = clamp(Number.isFinite(style.bottomOffset) ? style.bottomOffset : 64, 0, 320);

    this.box.style.fontSize = `${fontSize}px`;
    this.box.style.color = style.color || '#ffffff';
    this.box.style.backgroundColor = hexToRgba(
      style.backgroundColor || '#000000',
      style.backgroundOpacity,
    );

    if (style.position === 'top') {
      this.anchor.style.top = `${offset}px`;
      this.anchor.style.bottom = 'auto';
    } else {
      this.anchor.style.bottom = `${offset}px`;
      this.anchor.style.top = 'auto';
    }
  }

  /**
   * Handles true word-by-word streaming subtitle chunks with `(sequenceId, revision)`
   * ordering guard, independent JP/source rendering, Thai/JP-safe LCP word diffing,
   * and smooth adaptive reveal queue.
   */
  public showStreamChunk(chunk: SubtitleStreamChunkMessage): void {
    if (!this.streamGuard.accept(chunk.sequenceId, chunk.revision)) {
      return;
    }

    const isNewUtterance = this.currentUtteranceId !== chunk.utteranceId;
    if (isNewUtterance) {
      this.sourceRevealQueue.reset();
      this.targetRevealQueue.reset();
    }

    this.syncMountParent();
    this.currentUtteranceId = chunk.utteranceId;
    this.lastSequenceId = chunk.sequenceId;
    this.isCurrentlyStreaming = chunk.isStreaming;

    const payload: SubtitlePayload = {
      id: chunk.utteranceId,
      utteranceId: chunk.utteranceId,
      sequenceId: chunk.sequenceId,
      durationMs: chunk.durationMs,
      sourceText: chunk.sourceText,
      translatedText: chunk.translatedText,
      timestamp: chunk.timestamp ?? Date.now(),
      isFinal: chunk.isFinal,
      latencyMs: chunk.totalLatencyMs,
    };
    this.currentSubtitle = payload;

    const hasSource = chunk.sourceText.trim().length > 0;
    const hasTarget = chunk.translatedText.trim().length > 0;
    if (!hasSource && !hasTarget) {
      return;
    }

    const revealMode = this.settings.wordRevealMode ?? 'smooth';
    const lookaheadActive = (this.settings.lookaheadDelayMs ?? 0) > 0;
    const isInstant = revealMode === 'instant';
    const targetText = this.settings.dualSub
      ? chunk.translatedText
      : chunk.translatedText || chunk.sourceText;

    const sourceRevealing = this.applyPacedLine(
      this.settings.dualSub && hasSource,
      this.sourceRevealQueue,
      this.sourceCommitted,
      this.sourceActive,
      this.sourceLine,
      chunk.sourceText,
      this.settings.sourceLang || 'ja',
      chunk.durationMs,
      isInstant,
      lookaheadActive,
    );

    const targetRevealing = this.applyPacedLine(
      targetText.trim().length > 0,
      this.targetRevealQueue,
      this.targetCommitted,
      this.targetActive,
      this.targetLine,
      targetText,
      this.settings.targetLang || 'th',
      chunk.durationMs,
      isInstant,
      lookaheadActive,
    );

    this.updateStreamingCursor();

    this.box.dataset.state = chunk.isFinal ? 'final' : 'interim';
    this.box.dataset.visible = 'true';
    this.box.dataset.utteranceId = chunk.utteranceId;

    if (sourceRevealing || targetRevealing) {
      this.startRevealLoop();
    } else {
      this.stopRevealLoop();
    }

    if (isNewUtterance || this.box.getBoundingClientRect().width === 0) {
      this.applyAnchorTransform();
    }

    this.clearHideSubtitleTimer();
    this.hideSubtitleTimer = window.setTimeout(() => {
      this.hideSubtitle();
    }, AUTO_CLEAR_MS + (lookaheadActive && chunk.durationMs ? chunk.durationMs : 0));
  }

  public showSubtitle(payload: SubtitlePayload): void {
    // Out-of-order guard: drop stale translations carrying an older sequenceId.
    if (
      typeof payload.sequenceId === 'number' &&
      payload.sequenceId < this.lastSequenceId
    ) {
      return;
    }
    if (typeof payload.sequenceId === 'number') {
      this.lastSequenceId = payload.sequenceId;
    }

    const incomingUtteranceId = payload.utteranceId ?? payload.id;
    const isSameUtterance = this.currentUtteranceId === incomingUtteranceId;
    const lookaheadActive = (this.settings.lookaheadDelayMs ?? 0) > 0;

    // If this exact utterance is already being smoothly revealed via streaming chunks,
    // do not cancel the animation and snap the full sentence on screen.
    if (
      isSameUtterance &&
      (this.settings.wordRevealMode ?? 'smooth') === 'smooth' &&
      (this.sourceRevealQueue.pendingCount > 0 ||
        this.targetRevealQueue.pendingCount > 0 ||
        this.revealRafId !== null)
    ) {
      this.currentSubtitle = payload;
      this.isCurrentlyStreaming = false;
      this.updateStreamingCursor();
      this.box.dataset.state = payload.isFinal ? 'final' : 'interim';
      this.clearHideSubtitleTimer();
      this.hideSubtitleTimer = window.setTimeout(() => {
        this.hideSubtitle();
      }, AUTO_CLEAR_MS + (lookaheadActive && payload.durationMs ? payload.durationMs : 0));
      return;
    }

    this.syncMountParent();
    this.currentUtteranceId = incomingUtteranceId;
    this.currentSubtitle = payload;
    this.isCurrentlyStreaming = false;

    const hasSource = payload.sourceText.trim().length > 0;
    const hasTarget = payload.translatedText.trim().length > 0;
    if (!hasSource && !hasTarget) {
      this.hideSubtitle();
      return;
    }

    const revealMode = this.settings.wordRevealMode ?? 'smooth';
    if (revealMode === 'smooth') {
      if (!isSameUtterance) {
        this.sourceRevealQueue.reset();
        this.targetRevealQueue.reset();
      }
      const targetText = this.settings.dualSub
        ? payload.translatedText.trim()
        : payload.translatedText.trim() || payload.sourceText.trim();

      const sourceRevealing = this.applyPacedLine(
        this.settings.dualSub && hasSource,
        this.sourceRevealQueue,
        this.sourceCommitted,
        this.sourceActive,
        this.sourceLine,
        payload.sourceText.trim(),
        this.settings.sourceLang || 'ja',
        payload.durationMs,
        false,
        lookaheadActive,
      );
      const targetRevealing = this.applyPacedLine(
        targetText.length > 0,
        this.targetRevealQueue,
        this.targetCommitted,
        this.targetActive,
        this.targetLine,
        targetText,
        this.settings.targetLang || 'th',
        payload.durationMs,
        false,
        lookaheadActive,
      );
      if (sourceRevealing || targetRevealing) {
        this.startRevealLoop();
      } else {
        this.stopRevealLoop();
      }
    } else {
      this.stopRevealLoop();
      this.sourceRevealQueue.reset();
      this.targetRevealQueue.reset();
      this.renderSubtitleContent(payload);
    }

    this.updateStreamingCursor();
    this.box.dataset.state = payload.isFinal ? 'final' : 'interim';
    this.box.dataset.visible = 'true';
    this.box.dataset.utteranceId = incomingUtteranceId;

    if (!isSameUtterance || this.box.getBoundingClientRect().width === 0) {
      this.applyAnchorTransform();
    }

    // Auto-clear after 4.5s (+ utterance duration in lookahead mode) so captions finish smoothly.
    this.clearHideSubtitleTimer();
    this.hideSubtitleTimer = window.setTimeout(() => {
      this.hideSubtitle();
    }, AUTO_CLEAR_MS + (lookaheadActive && payload.durationMs ? payload.durationMs : 0));
  }

  private applyPacedLine(
    visible: boolean,
    queue: AdaptiveRevealQueue,
    committedEl: HTMLSpanElement,
    activeEl: HTMLSpanElement,
    lineEl: HTMLDivElement,
    text: string,
    lang: string,
    durationMs: number | undefined,
    isInstant: boolean,
    lookaheadActive: boolean,
  ): boolean {
    if (!visible || !text.trim()) {
      queue.reset();
      committedEl.textContent = '';
      activeEl.textContent = '';
      lineEl.classList.add('hidden');
      return false;
    }

    const totalWords = countVisibleWords(text, lang);
    const paceMs = computeSpeechPaceMs(durationMs, totalWords, lookaheadActive);
    // In speech-paced lookahead mode, disable burst catch-up so words appear
    // evenly across the spoken sentence instead of snapping all at once.
    queue.setPacing(paceMs, lookaheadActive ? Number.POSITIVE_INFINITY : 10);

    const snapshot = queue.update(text, lang, {
      mode: isInstant ? 'instant' : 'smooth',
      isFinal: isInstant,
    });
    this.applyWordSnapshot(committedEl, activeEl, snapshot);
    lineEl.classList.remove('hidden');
    return snapshot.isRevealing;
  }

  private renderSimpleLine(
    committedEl: HTMLSpanElement,
    activeEl: HTMLSpanElement,
    text: string,
  ): void {
    if (committedEl.textContent !== text) {
      committedEl.textContent = text;
    }
    activeEl.textContent = '';
  }

  private applyWordSnapshot(
    committedEl: HTMLSpanElement,
    activeEl: HTMLSpanElement,
    snapshot: AdaptiveRevealSnapshot,
  ): void {
    // Pin committed prefix DOM node without mutating unless it changed.
    if (committedEl.textContent !== snapshot.committed) {
      committedEl.textContent = snapshot.committed;
    }
    if (activeEl.textContent !== snapshot.active) {
      if (!snapshot.active) {
        activeEl.textContent = '';
        return;
      }
      // Replace only the newly revealed word span so committed text never flashes.
      const freshSpan = document.createElement('span');
      freshSpan.className = 'word-active';
      freshSpan.textContent = snapshot.active;
      activeEl.textContent = '';
      activeEl.appendChild(freshSpan);
    }
  }

  private updateStreamingCursor(): void {
    const showCursor =
      this.isCurrentlyStreaming && (this.settings.showStreamingCursor ?? true);
    this.streamCursor.classList.toggle('hidden', !showCursor);
  }

  private startRevealLoop(): void {
    if (this.revealRafId !== null) {
      return;
    }
    const step = (): void => {
      this.revealRafId = null;
      // Call tick() with no arg so it uses the queue's own clock (Date.now()),
      // avoiding mismatch with requestAnimationFrame's performance.now() timestamp.
      const nextSource = this.sourceRevealQueue.tick();
      if (nextSource) {
        this.applyWordSnapshot(this.sourceCommitted, this.sourceActive, nextSource);
      }
      const nextTarget = this.targetRevealQueue.tick();
      if (nextTarget) {
        this.applyWordSnapshot(this.targetCommitted, this.targetActive, nextTarget);
      }
      if (
        this.sourceRevealQueue.pendingCount > 0 ||
        this.targetRevealQueue.pendingCount > 0
      ) {
        this.revealRafId = window.requestAnimationFrame(step);
      }
    };
    this.revealRafId = window.requestAnimationFrame(step);
  }

  private stopRevealLoop(): void {
    if (this.revealRafId !== null) {
      window.cancelAnimationFrame(this.revealRafId);
      this.revealRafId = null;
    }
  }

  private renderSubtitleContent(payload: SubtitlePayload): boolean {
    const source = payload.sourceText.trim();
    const translated = payload.translatedText.trim();

    if (!source && !translated) {
      this.sourceCommitted.textContent = '';
      this.sourceActive.textContent = '';
      this.targetCommitted.textContent = '';
      this.targetActive.textContent = '';
      this.sourceLine.classList.add('hidden');
      this.targetLine.classList.add('hidden');
      return false;
    }

    if (this.settings.dualSub) {
      this.renderSimpleLine(this.sourceCommitted, this.sourceActive, source);
      this.renderSimpleLine(this.targetCommitted, this.targetActive, translated);
      this.sourceLine.classList.toggle('hidden', source.length === 0);
      this.targetLine.classList.toggle('hidden', translated.length === 0);
    } else {
      // Single-line mode prefers translated text, falling back to source text while translating.
      this.sourceCommitted.textContent = '';
      this.sourceActive.textContent = '';
      this.sourceLine.classList.add('hidden');
      this.renderSimpleLine(
        this.targetCommitted,
        this.targetActive,
        translated || source,
      );
      this.targetLine.classList.remove('hidden');
    }

    return true;
  }

  public hideSubtitle(): void {
    this.clearHideSubtitleTimer();
    this.stopRevealLoop();
    this.sourceRevealQueue.reset();
    this.targetRevealQueue.reset();
    this.isCurrentlyStreaming = false;
    this.updateStreamingCursor();
    this.currentSubtitle = null;
    this.currentUtteranceId = null;
    this.box.dataset.visible = 'false';
  }

  public showStatus(status: CaptureStatus, message?: string, error?: string): void {
    this.syncMountParent();

    if (
      status === 'capturing' &&
      message &&
      (message.startsWith('Listening') ||
        message.startsWith('Sending ') ||
        message.startsWith('Gemini heard no speech') ||
        message.startsWith('Gemini stream interrupted') ||
        message.startsWith('Gemini is temporarily overloaded'))
    ) {
      return;
    }

    this.clearHideStatusTimer();

    if (status === 'idle' || status === 'starting' || status === 'stopping') {
      this.lastSequenceId = 0;
      this.currentUtteranceId = null;
      this.isCurrentlyStreaming = false;
      this.streamGuard.reset();
      this.sourceRevealQueue.reset();
      this.targetRevealQueue.reset();
      this.stopRevealLoop();
      this.updateStreamingCursor();
    }

    if (status === 'idle') {
      this.statusPill.dataset.visible = 'false';
      if (this.currentSubtitle && !this.currentSubtitle.isFinal) {
        this.hideSubtitle();
      }
      return;
    }

    const label = this.resolveStatusLabel(status, message, error);
    this.statusPill.dataset.status = status;
    this.statusText.textContent = label;
    this.statusPill.dataset.visible = 'true';

    if (status === 'capturing') {
      this.hideStatusTimer = window.setTimeout(() => {
        this.statusPill.dataset.visible = 'false';
      }, 2200);
    } else if (status === 'error') {
      this.hideStatusTimer = window.setTimeout(() => {
        this.statusPill.dataset.visible = 'false';
      }, STATUS_AUTO_HIDE_MS + 2500);
    }
  }

  private resolveStatusLabel(
    status: CaptureStatus,
    message?: string,
    error?: string,
  ): string {
    if (status === 'error') {
      return `LiveSub error: ${error || message || 'Unknown error'}`;
    }
    if (message) {
      return message;
    }
    switch (status) {
      case 'starting':
        return 'LiveSub: Starting audio capture...';
      case 'capturing':
        return 'LiveSub: Live captions active';
      case 'stopping':
        return 'LiveSub: Stopping...';
      default:
        return '';
    }
  }

  private applyAnchorTransform(): void {
    const viewport = this.getViewportBounds();
    const boxRect = this.box.getBoundingClientRect();
    const style = this.settings.subtitleStyle;
    const baseOffset = clamp(
      Number.isFinite(style.bottomOffset) ? style.bottomOffset : 64,
      0,
      320,
    );

    const halfWidth = (boxRect.width || 0) / 2;
    const boxHeight = boxRect.height || 0;

    if (halfWidth > 0 && boxHeight > 0) {
      const maxOffsetX = Math.max(
        0,
        viewport.width / 2 - halfWidth - VIEWPORT_MARGIN_PX,
      );
      this.offsetX = clamp(this.offsetX, -maxOffsetX, maxOffsetX);

      if (style.position === 'top') {
        const minOffsetY = -(baseOffset - VIEWPORT_MARGIN_PX);
        const maxOffsetY = Math.max(
          minOffsetY,
          viewport.height - boxHeight - baseOffset - VIEWPORT_MARGIN_PX,
        );
        this.offsetY = clamp(this.offsetY, minOffsetY, maxOffsetY);
      } else {
        const maxOffsetY = baseOffset - VIEWPORT_MARGIN_PX;
        const minOffsetY = Math.min(
          maxOffsetY,
          -(viewport.height - boxHeight - baseOffset - VIEWPORT_MARGIN_PX),
        );
        this.offsetY = clamp(this.offsetY, minOffsetY, maxOffsetY);
      }
    }

    this.anchor.style.transform = `translate3d(calc(-50% + ${this.offsetX}px), ${this.offsetY}px, 0)`;
  }

  private getViewportBounds(): { width: number; height: number } {
    const fsEl = this.getFullscreenElement();
    if (fsEl && !this.isNonContainerFullscreen(fsEl)) {
      const rect = fsEl.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        return { width: rect.width, height: rect.height };
      }
    }
    return {
      width: window.innerWidth || document.documentElement.clientWidth,
      height: window.innerHeight || document.documentElement.clientHeight,
    };
  }

  private handlePointerDown(event: PointerEvent): void {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    this.isDragging = true;
    this.dragPointerId = event.pointerId;
    this.dragStartX = event.clientX;
    this.dragStartY = event.clientY;
    this.dragOriginOffsetX = this.offsetX;
    this.dragOriginOffsetY = this.offsetY;
    this.box.dataset.dragging = 'true';
    this.box.setPointerCapture(event.pointerId);
  }

  private handlePointerMove(event: PointerEvent): void {
    if (!this.isDragging || this.dragPointerId !== event.pointerId) {
      return;
    }
    event.preventDefault();
    this.offsetX = this.dragOriginOffsetX + (event.clientX - this.dragStartX);
    this.offsetY = this.dragOriginOffsetY + (event.clientY - this.dragStartY);
    this.applyAnchorTransform();
  }

  private handlePointerUp(event: PointerEvent): void {
    if (!this.isDragging || this.dragPointerId !== event.pointerId) {
      return;
    }
    this.isDragging = false;
    this.dragPointerId = null;
    this.box.dataset.dragging = 'false';
    if (this.box.hasPointerCapture(event.pointerId)) {
      this.box.releasePointerCapture(event.pointerId);
    }
  }

  private clearHideSubtitleTimer(): void {
    if (this.hideSubtitleTimer !== null) {
      window.clearTimeout(this.hideSubtitleTimer);
      this.hideSubtitleTimer = null;
    }
  }

  private clearHideStatusTimer(): void {
    if (this.hideStatusTimer !== null) {
      window.clearTimeout(this.hideStatusTimer);
      this.hideStatusTimer = null;
    }
  }
}
