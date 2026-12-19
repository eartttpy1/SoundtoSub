import { MAX_UTTERANCE_MS } from '../audio/constants';
import { RollingContextBuffer } from './rollingContext';

/**
 * Monotonic sequence guard preventing out-of-order translation responses from
 * overwriting newer subtitle text.
 */
export class SequenceGuard {
  private counter = 0;
  private latestAccepted = 0;

  nextSequenceId(): number {
    this.counter += 1;
    return this.counter;
  }

  get latestSequenceId(): number {
    return this.latestAccepted;
  }

  shouldAccept(sequenceId: number): boolean {
    return sequenceId >= this.latestAccepted;
  }

  accept(sequenceId: number): boolean {
    if (!this.shouldAccept(sequenceId)) {
      return false;
    }
    this.latestAccepted = sequenceId;
    return true;
  }

  reset(): void {
    this.counter = 0;
    this.latestAccepted = 0;
  }
}

export interface UtteranceCheckResult {
  utteranceId: string;
  shouldForceFinalize: boolean;
  durationMs: number;
}

/**
 * Tracks continuous speech duration and forces a soft-finalize when a speaker
 * talks past `maxUtteranceMs` (default: 5,000 ms) so subtitle lag cannot build up.
 */
export class MaxUtteranceTracker {
  private readonly maxUtteranceMs: number;
  private readonly prefix: string;
  private counter = 0;
  private activeUtteranceId: string | null = null;
  private startedAtMs: number | null = null;

  constructor(maxUtteranceMs: number = MAX_UTTERANCE_MS, prefix: string = 'utt') {
    this.maxUtteranceMs = Math.max(500, maxUtteranceMs);
    this.prefix = prefix;
  }

  get currentUtteranceId(): string | null {
    return this.activeUtteranceId;
  }

  ensureUtterance(nowMs: number): string {
    if (!this.activeUtteranceId) {
      this.counter += 1;
      this.activeUtteranceId = `${this.prefix}-${this.counter}`;
      this.startedAtMs = nowMs;
    }
    return this.activeUtteranceId;
  }

  feed(nowMs: number, hasSpeech: boolean): UtteranceCheckResult {
    if (!hasSpeech) {
      const id = this.ensureUtterance(nowMs);
      const durationMs = this.startedAtMs === null ? 0 : Math.max(0, nowMs - this.startedAtMs);
      return { utteranceId: id, shouldForceFinalize: false, durationMs };
    }

    const utteranceId = this.ensureUtterance(nowMs);
    const durationMs = this.startedAtMs === null ? 0 : Math.max(0, nowMs - this.startedAtMs);

    if (durationMs >= this.maxUtteranceMs) {
      // Caller should emit soft-final for `utteranceId`; next speech starts a fresh ID.
      this.completeUtterance();
      return {
        utteranceId,
        shouldForceFinalize: true,
        durationMs,
      };
    }

    return {
      utteranceId,
      shouldForceFinalize: false,
      durationMs,
    };
  }

  completeUtterance(): void {
    this.activeUtteranceId = null;
    this.startedAtMs = null;
  }

  reset(): void {
    this.activeUtteranceId = null;
    this.startedAtMs = null;
    this.counter = 0;
  }
}

export interface TranslationStageResult {
  utteranceId: string;
  sequenceId: number;
  isFinal: boolean;
  sourceText: string;
  translatedText: string;
  latencyMs: number;
  timestamp: number;
}

export interface SpeculativePipelineOptions {
  /** Minimum delay between interim translation requests (default: 300 ms). */
  interimThrottleMs?: number;
  /** Rolling context buffer size for final translation (default: 3). */
  contextSize?: number;
  /** Fast, short-prompt translation for in-progress interim text. */
  translateInterim: (text: string, signal: AbortSignal) => Promise<string>;
  /** Full context + glossary translation for finalized sentences. */
  translateFinal: (
    text: string,
    contextPrompt: string,
    signal: AbortSignal,
  ) => Promise<string>;
  /** Receives accepted, strictly ordered translation results. */
  onResult: (result: TranslationStageResult) => void;
  /** Optional clock override for deterministic unit tests. */
  now?: () => number;
}

/**
 * 2-Stage Speculative Translation Pipeline:
 * - Interim stage: throttled + cancels prior in-flight interim request via AbortController.
 * - Final stage: cancels stale interim request, translates with Rolling Context (3)
 *   and overwrites the same `utteranceId`.
 * - Out-of-order guard: drops any response whose `sequenceId` is older than the
 *   latest accepted emission.
 */
export class SpeculativeTranslationPipeline {
  private readonly sequenceGuard = new SequenceGuard();
  private readonly contextBuffer: RollingContextBuffer;
  private readonly translateInterim: SpeculativePipelineOptions['translateInterim'];
  private readonly translateFinal: SpeculativePipelineOptions['translateFinal'];
  private readonly onResult: SpeculativePipelineOptions['onResult'];
  private readonly now: () => number;

  private interimThrottleMs: number;
  private activeInterimController: AbortController | null = null;
  private activeFinalControllers = new Set<AbortController>();
  private lastInterimDispatchAt = 0;
  private pendingInterimTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingInterim: {
    utteranceId: string;
    sourceText: string;
    sttReceivedAt: number;
  } | null = null;

  constructor(options: SpeculativePipelineOptions) {
    this.interimThrottleMs = Math.max(0, options.interimThrottleMs ?? 300);
    this.contextBuffer = new RollingContextBuffer(options.contextSize ?? 3);
    this.translateInterim = options.translateInterim;
    this.translateFinal = options.translateFinal;
    this.onResult = options.onResult;
    this.now = options.now ?? (() => Date.now());
  }

  setThrottleMs(throttleMs: number): void {
    this.interimThrottleMs = Math.max(0, throttleMs);
  }

  submitInterim(
    utteranceId: string,
    sourceText: string,
    sttReceivedAt: number = this.now(),
  ): void {
    const trimmed = sourceText.trim();
    if (!trimmed) {
      return;
    }

    // Cancel any older in-flight interim request immediately so only the latest runs.
    this.abortActiveInterim();

    const elapsed = this.now() - this.lastInterimDispatchAt;
    if (this.interimThrottleMs === 0 || elapsed >= this.interimThrottleMs) {
      this.clearPendingInterimTimer();
      this.pendingInterim = null;
      void this.dispatchInterim(utteranceId, trimmed, sttReceivedAt);
      return;
    }

    this.pendingInterim = {
      utteranceId,
      sourceText: trimmed,
      sttReceivedAt,
    };

    if (this.pendingInterimTimer === null) {
      const waitMs = Math.max(0, this.interimThrottleMs - elapsed);
      this.pendingInterimTimer = setTimeout(() => {
        this.pendingInterimTimer = null;
        const queued = this.pendingInterim;
        this.pendingInterim = null;
        if (queued) {
          void this.dispatchInterim(
            queued.utteranceId,
            queued.sourceText,
            queued.sttReceivedAt,
          );
        }
      }, waitMs);
    }
  }

  async submitFinal(
    utteranceId: string,
    sourceText: string,
    sttReceivedAt: number = this.now(),
  ): Promise<void> {
    const trimmed = sourceText.trim();
    if (!trimmed) {
      return;
    }

    this.clearPendingInterimTimer();
    this.pendingInterim = null;
    this.abortActiveInterim();

    const sequenceId = this.sequenceGuard.nextSequenceId();
    const controller = new AbortController();
    this.activeFinalControllers.add(controller);

    const contextPrompt = this.contextBuffer.formatForPrompt();
    try {
      const translatedText = (
        await this.translateFinal(trimmed, contextPrompt, controller.signal)
      ).trim();

      if (controller.signal.aborted || !translatedText) {
        return;
      }

      if (!this.sequenceGuard.accept(sequenceId)) {
        return;
      }

      this.contextBuffer.push({
        sourceText: trimmed,
        translatedText,
      });

      this.onResult({
        utteranceId,
        sequenceId,
        isFinal: true,
        sourceText: trimmed,
        translatedText,
        latencyMs: Math.max(0, this.now() - sttReceivedAt),
        timestamp: sttReceivedAt,
      });
    } finally {
      this.activeFinalControllers.delete(controller);
    }
  }

  /**
   * Direct emission helper for combined STT+MT streams that already return
   * translated text without a separate translation HTTP call.
   */
  emitDirect(
    utteranceId: string,
    sourceText: string,
    translatedText: string,
    isFinal: boolean,
    sttReceivedAt: number = this.now(),
  ): boolean {
    const sequenceId = this.sequenceGuard.nextSequenceId();
    if (!this.sequenceGuard.accept(sequenceId)) {
      return false;
    }

    if (isFinal && (sourceText.trim() || translatedText.trim())) {
      this.contextBuffer.push({
        sourceText: sourceText.trim(),
        translatedText: translatedText.trim(),
      });
    }

    this.onResult({
      utteranceId,
      sequenceId,
      isFinal,
      sourceText: sourceText.trim(),
      translatedText: translatedText.trim(),
      latencyMs: Math.max(0, this.now() - sttReceivedAt),
      timestamp: sttReceivedAt,
    });
    return true;
  }

  /**
   * Attempts to emit an externally-issued sequence ID through the out-of-order guard.
   */
  tryAcceptExternal(sequenceId: number): boolean {
    return this.sequenceGuard.accept(sequenceId);
  }

  clearContext(): void {
    this.contextBuffer.clear();
  }

  dispose(): void {
    this.clearPendingInterimTimer();
    this.pendingInterim = null;
    this.abortActiveInterim();
    for (const controller of this.activeFinalControllers) {
      controller.abort();
    }
    this.activeFinalControllers.clear();
    this.sequenceGuard.reset();
    this.contextBuffer.clear();
  }

  private async dispatchInterim(
    utteranceId: string,
    sourceText: string,
    sttReceivedAt: number,
  ): Promise<void> {
    this.abortActiveInterim();

    const sequenceId = this.sequenceGuard.nextSequenceId();
    const controller = new AbortController();
    this.activeInterimController = controller;
    this.lastInterimDispatchAt = this.now();

    try {
      const translatedText = (
        await this.translateInterim(sourceText, controller.signal)
      ).trim();

      if (controller.signal.aborted || !translatedText) {
        return;
      }

      if (!this.sequenceGuard.accept(sequenceId)) {
        return;
      }

      this.onResult({
        utteranceId,
        sequenceId,
        isFinal: false,
        sourceText,
        translatedText,
        latencyMs: Math.max(0, this.now() - sttReceivedAt),
        timestamp: sttReceivedAt,
      });
    } catch (err) {
      if (controller.signal.aborted) {
        return;
      }
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      throw err;
    } finally {
      if (this.activeInterimController === controller) {
        this.activeInterimController = null;
      }
    }
  }

  private abortActiveInterim(): void {
    if (this.activeInterimController) {
      this.activeInterimController.abort();
      this.activeInterimController = null;
    }
  }

  private clearPendingInterimTimer(): void {
    if (this.pendingInterimTimer !== null) {
      clearTimeout(this.pendingInterimTimer);
      this.pendingInterimTimer = null;
    }
  }
}
