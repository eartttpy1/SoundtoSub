/**
 * Lookahead video delay engine using a hardware-downscaled `ImageBitmap` ring buffer.
 *
 * When `lookaheadDelayMs > 0` (e.g., 3,000 ms), `offscreen` delays speaker audio
 * via a Web Audio `DelayNode` while feeding un-delayed audio to Gemini. This class
 * delays the rendered video frame by the exact same `lookaheadDelayMs` on a
 * non-interactive `<canvas>` overlay positioned over the `<video>` element (below
 * the subtitle Shadow DOM host), achieving ~0 ms lip-synced live subtitles even on
 * REST/Free-Tier APIs.
 */

export interface CloseableFrame {
  timestampMs: number;
  close(): void;
}

/**
 * Pure, memory-safe ring buffer for timestamped video frames.
 * Calls `frame.close()` whenever a frame is evicted or cleared to prevent GPU leaks.
 */
export class FrameRingBuffer<T extends CloseableFrame> {
  private readonly maxAgeMarginMs: number;
  private frames: T[] = [];

  constructor(maxAgeMarginMs: number = 1200) {
    this.maxAgeMarginMs = Math.max(200, maxAgeMarginMs);
  }

  get size(): number {
    return this.frames.length;
  }

  push(frame: T, delayMs: number): void {
    this.frames.push(frame);
    const cutoff = frame.timestampMs - (Math.max(0, delayMs) + this.maxAgeMarginMs);
    this.evictOlderThan(cutoff);
  }

  /**
   * Returns the frame closest to `nowMs - delayMs` (without exceeding it) and
   * evicts older frames that are no longer needed for playback.
   */
  selectFrame(nowMs: number, delayMs: number): T | null {
    if (this.frames.length === 0) {
      return null;
    }

    const targetTime = nowMs - Math.max(0, delayMs);
    let candidateIndex = -1;

    for (let i = 0; i < this.frames.length; i++) {
      if (this.frames[i].timestampMs <= targetTime) {
        candidateIndex = i;
      } else {
        break;
      }
    }

    if (candidateIndex < 0) {
      // Buffer is still warming up — return null so caller can keep showing loading frame or live video.
      return null;
    }

    // Keep the chosen frame and drop strictly older frames immediately.
    if (candidateIndex > 0) {
      const evicted = this.frames.splice(0, candidateIndex);
      for (const frame of evicted) {
        frame.close();
      }
    }

    return this.frames[0] ?? null;
  }

  evictOlderThan(cutoffTimestampMs: number): void {
    let dropCount = 0;
    while (
      dropCount < this.frames.length - 1 &&
      this.frames[dropCount].timestampMs < cutoffTimestampMs
    ) {
      dropCount += 1;
    }
    if (dropCount > 0) {
      const evicted = this.frames.splice(0, dropCount);
      for (const frame of evicted) {
        frame.close();
      }
    }
  }

  clear(): void {
    for (const frame of this.frames) {
      frame.close();
    }
    this.frames = [];
  }
}

/**
 * Computes how long (in ms) the subtitle overlay should wait before displaying
 * a translated cue so it lands right on the delayed video/audio moment.
 */
export function computeSubtitleDisplayDelayMs(
  chunkTimestampMs: number | undefined,
  lookaheadDelayMs: number,
  nowMs: number = Date.now(),
): number {
  if (
    lookaheadDelayMs <= 0 ||
    typeof chunkTimestampMs !== 'number' ||
    !Number.isFinite(chunkTimestampMs)
  ) {
    return 0;
  }
  const targetShowTime = chunkTimestampMs + lookaheadDelayMs;
  return Math.max(0, Math.round(targetShowTime - nowMs));
}

interface BitmapFrame extends CloseableFrame {
  bitmap: ImageBitmap;
  close(): void;
}

interface DocumentWithWebkitFullscreen extends Document {
  webkitFullscreenElement?: Element | null;
}

const DELAY_CANVAS_ID = 'livesub-delay-canvas';
const MAX_CAPTURE_WIDTH = 960;
const CAPTURE_MIN_INTERVAL_MS = 40; // ~25 fps cap for low RAM/GPU footprint

export interface VideoDelayerOptions {
  onUnavailable?: (reason: string) => void;
}

export class VideoDelayer {
  private readonly buffer = new FrameRingBuffer<BitmapFrame>(1200);
  private readonly onUnavailable?: (reason: string) => void;

  private delayMs = 0;
  private active = false;
  private video: HTMLVideoElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private rafId: number | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private captureInFlight = false;
  private lastCaptureAt = 0;
  private disposed = false;

  private readonly onSeekingBound: () => void;
  private readonly onEndedBound: () => void;
  private readonly onSyncLayoutBound: () => void;

  constructor(options?: VideoDelayerOptions) {
    this.onUnavailable = options?.onUnavailable;
    this.onSeekingBound = () => {
      this.buffer.clear();
    };
    this.onEndedBound = () => {
      this.buffer.clear();
    };
    this.onSyncLayoutBound = () => {
      this.syncCanvasMountAndRect();
    };
  }

  get isActive(): boolean {
    return this.active && this.delayMs > 0;
  }

  get currentDelayMs(): number {
    return this.delayMs;
  }

  configure(delayMs: number, capturing: boolean): void {
    const safeDelay = Number.isFinite(delayMs) ? Math.max(0, Math.min(10_000, delayMs)) : 0;
    const prevDelay = this.delayMs;
    this.delayMs = safeDelay;

    if (!capturing || safeDelay <= 0) {
      this.stop();
      return;
    }

    if (prevDelay !== safeDelay && prevDelay > 0) {
      this.buffer.clear();
    }

    if (!this.active) {
      this.start();
    } else {
      this.syncCanvasMountAndRect();
    }
  }

  private start(): void {
    if (this.disposed) {
      return;
    }
    const video = this.findPrimaryVideo();
    if (!video) {
      return;
    }

    this.active = true;
    this.attachVideo(video);
    this.ensureCanvas();
    this.syncCanvasMountAndRect();

    document.addEventListener('fullscreenchange', this.onSyncLayoutBound);
    document.addEventListener('webkitfullscreenchange', this.onSyncLayoutBound);
    window.addEventListener('resize', this.onSyncLayoutBound);
    window.addEventListener('scroll', this.onSyncLayoutBound, true);

    this.startLoop();
  }

  stop(): void {
    this.active = false;
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }

    document.removeEventListener('fullscreenchange', this.onSyncLayoutBound);
    document.removeEventListener('webkitfullscreenchange', this.onSyncLayoutBound);
    window.removeEventListener('resize', this.onSyncLayoutBound);
    window.removeEventListener('scroll', this.onSyncLayoutBound, true);

    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }

    if (this.video) {
      this.video.removeEventListener('seeking', this.onSeekingBound);
      this.video.removeEventListener('ended', this.onEndedBound);
      this.video = null;
    }

    if (this.canvas) {
      this.canvas.remove();
      this.canvas = null;
      this.ctx = null;
    }

    this.buffer.clear();
    this.captureInFlight = false;
  }

  destroy(): void {
    this.disposed = true;
    this.stop();
  }

  private findPrimaryVideo(): HTMLVideoElement | null {
    const videos = Array.from(document.querySelectorAll('video'));
    if (videos.length === 0) {
      return null;
    }
    let best: HTMLVideoElement | null = null;
    let bestArea = 0;
    for (const v of videos) {
      const rect = v.getBoundingClientRect();
      const area = rect.width * rect.height;
      if (area > bestArea) {
        bestArea = area;
        best = v;
      }
    }
    return best ?? videos[0];
  }

  private attachVideo(video: HTMLVideoElement): void {
    if (this.video === video) {
      return;
    }
    if (this.video) {
      this.video.removeEventListener('seeking', this.onSeekingBound);
      this.video.removeEventListener('ended', this.onEndedBound);
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
    }

    this.video = video;
    video.addEventListener('seeking', this.onSeekingBound);
    video.addEventListener('ended', this.onEndedBound);

    if (typeof ResizeObserver === 'function') {
      this.resizeObserver = new ResizeObserver(() => {
        this.syncCanvasMountAndRect();
      });
      this.resizeObserver.observe(video);
    }
  }

  private ensureCanvas(): void {
    if (this.canvas) {
      return;
    }
    const existing = document.getElementById(DELAY_CANVAS_ID);
    if (existing) {
      existing.remove();
    }

    const canvas = document.createElement('canvas');
    canvas.id = DELAY_CANVAS_ID;
    canvas.style.position = 'absolute';
    canvas.style.inset = '0';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.pointerEvents = 'none';
    canvas.style.zIndex = '1'; // Above <video>, below player controls & subtitle overlay
    canvas.style.background = '#000';
    canvas.style.objectFit = 'contain';
    canvas.style.opacity = '0';
    canvas.style.transition = 'opacity 180ms ease';

    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
  }

  private getMountParent(video: HTMLVideoElement): Element | null {
    const videoParent = video.parentElement;
    if (videoParent && videoParent !== document.body && videoParent !== document.documentElement) {
      return videoParent;
    }
    const doc = document as DocumentWithWebkitFullscreen;
    const fsEl = doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
    if (fsEl && fsEl.tagName.toUpperCase() !== 'VIDEO') {
      return fsEl;
    }
    return document.body ?? document.documentElement;
  }

  private syncCanvasMountAndRect(): void {
    if (!this.active || !this.canvas) {
      return;
    }
    const video = this.video?.isConnected ? this.video : this.findPrimaryVideo();
    if (!video) {
      return;
    }
    if (video !== this.video) {
      this.attachVideo(video);
      this.buffer.clear();
    }

    const parent = this.getMountParent(video);
    if (!parent) {
      return;
    }

    const insideVideoParent = parent === video.parentElement;
    if (insideVideoParent) {
      const nextSibling = video.nextSibling;
      if (this.canvas.parentElement !== parent || this.canvas.previousSibling !== video) {
        parent.insertBefore(this.canvas, nextSibling);
      }
      this.canvas.style.position = 'absolute';
      this.canvas.style.left = `${video.offsetLeft}px`;
      this.canvas.style.top = `${video.offsetTop}px`;
      this.canvas.style.width = `${video.offsetWidth || video.getBoundingClientRect().width}px`;
      this.canvas.style.height = `${video.offsetHeight || video.getBoundingClientRect().height}px`;
      this.canvas.style.zIndex = '1';
      return;
    }

    if (this.canvas.parentElement !== parent || !this.canvas.isConnected) {
      parent.appendChild(this.canvas);
    }

    const rect = video.getBoundingClientRect();
    this.canvas.style.position = 'fixed';
    this.canvas.style.left = `${rect.left}px`;
    this.canvas.style.top = `${rect.top}px`;
    this.canvas.style.width = `${rect.width}px`;
    this.canvas.style.height = `${rect.height}px`;
    this.canvas.style.zIndex = '2147483646';
  }

  private startLoop(): void {
    if (this.rafId !== null) {
      return;
    }

    const tick = (): void => {
      this.rafId = null;
      if (!this.active) {
        return;
      }

      const now = performance.now();
      const video = this.video?.isConnected ? this.video : this.findPrimaryVideo();
      if (video && video !== this.video) {
        this.attachVideo(video);
        this.buffer.clear();
      }

      if (video && !video.paused && !video.ended && video.readyState >= 2) {
        this.maybeCaptureFrame(video, now);
        this.renderDelayedFrame(now);
      }

      this.rafId = window.requestAnimationFrame(tick);
    };

    this.rafId = window.requestAnimationFrame(tick);
  }

  private maybeCaptureFrame(video: HTMLVideoElement, now: number): void {
    if (this.captureInFlight || now - this.lastCaptureAt < CAPTURE_MIN_INTERVAL_MS) {
      return;
    }
    if (video.videoWidth === 0 || video.videoHeight === 0) {
      return;
    }

    this.lastCaptureAt = now;
    this.captureInFlight = true;

    const targetWidth = Math.min(video.videoWidth, MAX_CAPTURE_WIDTH);
    const scale = targetWidth / video.videoWidth;
    const targetHeight = Math.max(1, Math.round(video.videoHeight * scale));

    void createImageBitmap(video, {
      resizeWidth: targetWidth,
      resizeHeight: targetHeight,
      resizeQuality: 'low',
    })
      .then((bitmap) => {
        if (!this.active || this.disposed) {
          bitmap.close();
          return;
        }
        this.buffer.push(
          {
            timestampMs: now,
            bitmap,
            close: () => bitmap.close(),
          },
          this.delayMs,
        );
      })
      .catch(() => {
        // DRM-protected or tainted cross-origin video cannot be read by canvas.
        this.stop();
        this.onUnavailable?.('Lookahead video delay is unavailable on this protected video.');
      })
      .finally(() => {
        this.captureInFlight = false;
      });
  }

  private renderDelayedFrame(now: number): void {
    if (!this.canvas || !this.ctx) {
      return;
    }
    const frame = this.buffer.selectFrame(now, this.delayMs);
    if (!frame) {
      // Keep canvas transparent while warming up so user sees normal video until buffer fills.
      return;
    }

    if (
      this.canvas.width !== frame.bitmap.width ||
      this.canvas.height !== frame.bitmap.height
    ) {
      this.canvas.width = frame.bitmap.width;
      this.canvas.height = frame.bitmap.height;
    }

    try {
      this.ctx.drawImage(frame.bitmap, 0, 0);
      this.canvas.style.opacity = '1';
    } catch {
      this.stop();
      this.onUnavailable?.('Lookahead video delay stopped because video frame is protected.');
    }
  }
}
