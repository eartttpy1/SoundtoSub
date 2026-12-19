import {
  DEFAULT_USER_SETTINGS,
  type CaptureStatus,
  type SubtitlePayload,
  type SubtitleStyle,
  type UserSettings,
} from '../types/messages';

const HOST_ELEMENT_ID = 'livesub-jp-th-host';
const FINAL_AUTO_HIDE_MS = 6500;
const STATUS_AUTO_HIDE_MS = 4000;
const VIEWPORT_MARGIN_PX = 8;

interface DocumentWithWebkitFullscreen extends Document {
  webkitFullscreenElement?: Element | null;
}

const OVERLAY_STYLES = `
  :host {
    all: initial;
    position: fixed !important;
    inset: 0 !important;
    width: 100vw !important;
    height: 100vh !important;
    pointer-events: none !important;
    z-index: 2147483647 !important;
    font-family: 'Noto Sans Thai', 'Noto Sans JP', 'Sarabun', 'Hiragino Sans',
      'Yu Gothic', system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
    box-sizing: border-box;
    user-select: none;
    -webkit-font-smoothing: antialiased;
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
    max-width: min(92vw, 1100px);
    pointer-events: none;
    will-change: transform;
  }

  .subtitle-box {
    pointer-events: auto;
    cursor: grab;
    touch-action: none;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.2em;
    padding: 0.42em 0.85em;
    border-radius: 10px;
    text-align: center;
    word-break: break-word;
    overflow-wrap: anywhere;
    box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35);
    border: 1px solid rgba(255, 255, 255, 0.08);
    transition: opacity 160ms ease, border-color 160ms ease, transform 120ms ease;
    opacity: 0;
    visibility: hidden;
    text-shadow:
      0 1px 3px rgba(0, 0, 0, 0.88),
      0 0 8px rgba(0, 0, 0, 0.55);
  }

  .subtitle-box[data-visible="true"] {
    visibility: visible;
  }

  .subtitle-box[data-state="final"][data-visible="true"] {
    opacity: 1;
    border-color: rgba(255, 255, 255, 0.14);
  }

  .subtitle-box[data-state="interim"][data-visible="true"] {
    opacity: 0.78;
    border-color: rgba(255, 255, 255, 0.28);
    border-style: dashed;
  }

  .subtitle-box[data-dragging="true"] {
    cursor: grabbing;
    border-color: rgba(56, 189, 248, 0.75);
  }

  .sub-source {
    font-size: 0.76em;
    font-weight: 400;
    line-height: 1.35;
    opacity: 0.92;
  }

  .sub-target {
    font-size: 1em;
    font-weight: 600;
    line-height: 1.38;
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
  private readonly targetLine: HTMLDivElement;
  private readonly statusPill: HTMLDivElement;
  private readonly statusText: HTMLSpanElement;

  private settings: UserSettings;
  private currentSubtitle: SubtitlePayload | null = null;
  private hideSubtitleTimer: number | null = null;
  private hideStatusTimer: number | null = null;

  private offsetX = 0;
  private offsetY = 0;
  private isDragging = false;
  private dragPointerId: number | null = null;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragOriginOffsetX = 0;
  private dragOriginOffsetY = 0;

  private readonly onFullscreenChangeBound: () => void;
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

    this.targetLine = document.createElement('div');
    this.targetLine.className = 'sub-target';

    this.box.append(this.sourceLine, this.targetLine);
    this.anchor.append(this.box);
    layer.append(this.statusPill, this.anchor);
    this.shadow.append(styleEl, layer);

    this.onFullscreenChangeBound = () => {
      this.syncMountParent();
      this.applyAnchorTransform();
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

  private getMountParent(): Element | null {
    const doc = document as DocumentWithWebkitFullscreen;
    const fullscreenEl = doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
    return fullscreenEl ?? document.body ?? document.documentElement;
  }

  private syncMountParent(): void {
    const target = this.getMountParent();
    if (!target) {
      return;
    }
    if (this.host.parentElement !== target) {
      target.appendChild(this.host);
    }
  }

  private attachEvents(): void {
    document.addEventListener('fullscreenchange', this.onFullscreenChangeBound);
    document.addEventListener('webkitfullscreenchange', this.onFullscreenChangeBound);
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
    document.removeEventListener('fullscreenchange', this.onFullscreenChangeBound);
    document.removeEventListener('webkitfullscreenchange', this.onFullscreenChangeBound);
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
    if (this.currentSubtitle) {
      this.renderSubtitleContent(this.currentSubtitle);
    }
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

  public showSubtitle(payload: SubtitlePayload): void {
    this.syncMountParent();
    this.currentSubtitle = payload;

    const hasContent = this.renderSubtitleContent(payload);
    if (!hasContent) {
      this.hideSubtitle();
      return;
    }

    this.box.dataset.state = payload.isFinal ? 'final' : 'interim';
    this.box.dataset.visible = 'true';
    this.applyAnchorTransform();

    this.clearHideSubtitleTimer();
    if (payload.isFinal) {
      this.hideSubtitleTimer = window.setTimeout(() => {
        this.hideSubtitle();
      }, FINAL_AUTO_HIDE_MS);
    }
  }

  private renderSubtitleContent(payload: SubtitlePayload): boolean {
    const source = payload.sourceText.trim();
    const translated = payload.translatedText.trim();

    if (!source && !translated) {
      this.sourceLine.textContent = '';
      this.targetLine.textContent = '';
      this.sourceLine.classList.add('hidden');
      this.targetLine.classList.add('hidden');
      return false;
    }

    if (this.settings.dualSub) {
      this.sourceLine.textContent = source;
      this.targetLine.textContent = translated;
      this.sourceLine.classList.toggle('hidden', source.length === 0);
      this.targetLine.classList.toggle('hidden', translated.length === 0);
    } else {
      // Single-line mode prefers translated text, falling back to source text while translating.
      this.sourceLine.textContent = '';
      this.sourceLine.classList.add('hidden');
      this.targetLine.textContent = translated || source;
      this.targetLine.classList.remove('hidden');
    }

    return true;
  }

  public hideSubtitle(): void {
    this.clearHideSubtitleTimer();
    this.currentSubtitle = null;
    this.box.dataset.visible = 'false';
  }

  public showStatus(status: CaptureStatus, message?: string, error?: string): void {
    this.syncMountParent();
    this.clearHideStatusTimer();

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
    const doc = document as DocumentWithWebkitFullscreen;
    const fsEl = doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
    if (fsEl) {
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
