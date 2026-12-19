export interface WordDiffResult {
  committedWords: string[];
  activeWords: string[];
  committed: string;
  active: string;
}

interface SegmenterLike {
  segment(input: string): Iterable<{ segment: string }>;
}

interface IntlWithSegmenter {
  Segmenter?: new (
    locale?: string | string[],
    options?: { granularity?: 'grapheme' | 'word' | 'sentence' },
  ) => SegmenterLike;
}

const segmenterCache = new Map<string, SegmenterLike | null>();

function getSegmenter(
  lang: string,
  granularity: 'word' | 'grapheme',
): SegmenterLike | null {
  const key = `${lang}:${granularity}`;
  if (segmenterCache.has(key)) {
    return segmenterCache.get(key) ?? null;
  }

  const SegmenterCtor = (Intl as unknown as IntlWithSegmenter).Segmenter;
  if (typeof SegmenterCtor !== 'function') {
    segmenterCache.set(key, null);
    return null;
  }

  try {
    const instance = new SegmenterCtor(lang || undefined, { granularity });
    segmenterCache.set(key, instance);
    return instance;
  } catch {
    segmenterCache.set(key, null);
    return null;
  }
}

/**
 * Segments text into natural word units without splitting Thai floating vowels
 * or tone marks away from their base consonants.
 * Uses `Intl.Segmenter(lang, { granularity: 'word' })` with safe fallback to
 * grapheme clusters or the full string.
 */
export function segmentWords(text: string, lang: string = 'th'): string[] {
  if (!text) {
    return [];
  }

  const wordSegmenter = getSegmenter(lang, 'word');
  if (wordSegmenter) {
    const words: string[] = [];
    for (const part of wordSegmenter.segment(text)) {
      if (part.segment.length > 0) {
        words.push(part.segment);
      }
    }
    return words;
  }

  const graphemeSegmenter = getSegmenter(lang, 'grapheme');
  if (graphemeSegmenter) {
    const clusters: string[] = [];
    for (const part of graphemeSegmenter.segment(text)) {
      if (part.segment.length > 0) {
        clusters.push(part.segment);
      }
    }
    return clusters;
  }

  return [text];
}

/**
 * Computes Longest Common Prefix (LCP) diff at word level between `prevText`
 * and `nextText`.
 * - `committed`: stable leading words whose DOM nodes stay pinned (no flicker).
 * - `active`: new or revised trailing words (e.g., when Japanese negates at sentence end).
 */
export function diffWordsLcp(
  prevText: string,
  nextText: string,
  lang: string = 'th',
): WordDiffResult {
  if (!nextText) {
    return {
      committedWords: [],
      activeWords: [],
      committed: '',
      active: '',
    };
  }

  if (!prevText) {
    const nextWords = segmentWords(nextText, lang);
    return {
      committedWords: [],
      activeWords: nextWords,
      committed: '',
      active: nextText,
    };
  }

  const prevWords = segmentWords(prevText, lang);
  const nextWords = segmentWords(nextText, lang);
  const maxCommon = Math.min(prevWords.length, nextWords.length);

  let prefixLen = 0;
  while (prefixLen < maxCommon && prevWords[prefixLen] === nextWords[prefixLen]) {
    prefixLen += 1;
  }

  const committedWords = nextWords.slice(0, prefixLen);
  const activeWords = nextWords.slice(prefixLen);

  return {
    committedWords,
    activeWords,
    committed: committedWords.join(''),
    active: activeWords.join(''),
  };
}

export interface AdaptiveRevealSnapshot {
  committed: string;
  active: string;
  fullText: string;
  pendingCount: number;
  isRevealing: boolean;
}

export interface AdaptiveRevealQueueOptions {
  /** Base interval between word reveals in smooth mode (default: 35 ms). */
  stepIntervalMs?: number;
  /** Queue threshold above which reveal accelerates to catch up (default: 6). */
  catchUpThreshold?: number;
  /** Number of words emitted per tick while catching up (default: 3). */
  catchUpBatchSize?: number;
  now?: () => number;
}

/**
 * Smooth word-by-word reveal queue for streaming subtitles:
 * - Releases 1 word every ~35 ms in smooth mode.
 * - Catch-up rule: when >6 words are queued, releases 2-3 words per tick so
 *   display never lags behind speech.
 * - When `isFinal === true` or mode is `'instant'`, flushes immediately.
 */
/**
 * Computes a natural per-word reveal interval (ms) paced across the actual
 * spoken duration of an utterance.
 * - With `durationMs`: spreads words across ~85% of the spoken clip (clamped 110–460 ms/word).
 * - Without `durationMs`: falls back to a calm reading pace (140 ms/word).
 */
export function countVisibleWords(text: string, lang: string = 'th'): number {
  return segmentWords(text, lang).filter((token) => token.trim().length > 0).length;
}

export function computeSpeechPaceMs(
  durationMs: number | undefined,
  wordCount: number,
  lookaheadActive: boolean,
): number {
  const safeWords = Math.max(1, wordCount);
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
    const targetSpanMs = lookaheadActive ? durationMs * 0.85 : durationMs * 0.55;
    const raw = Math.round(targetSpanMs / safeWords);
    return Math.min(460, Math.max(110, raw));
  }
  return lookaheadActive ? 220 : 140;
}

export class AdaptiveRevealQueue {
  private stepIntervalMs: number;
  private catchUpThreshold: number;
  private readonly catchUpBatchSize: number;
  private readonly now: () => number;

  private committedWords: string[] = [];
  private revealedActiveWords: string[] = [];
  private pendingWords: string[] = [];
  private lastStepAt = -1;
  private lastTargetText = '';

  constructor(options?: AdaptiveRevealQueueOptions) {
    this.stepIntervalMs = Math.max(10, options?.stepIntervalMs ?? 35);
    this.catchUpThreshold = Math.max(1, options?.catchUpThreshold ?? 6);
    this.catchUpBatchSize = Math.max(2, options?.catchUpBatchSize ?? 3);
    this.now = options?.now ?? (() => Date.now());
  }

  /**
   * Dynamically adjusts reveal speed (e.g., matching actual spoken utterance duration).
   * Pass a very large `catchUpThreshold` (e.g. `Infinity`) to disable burst catch-up
   * during speech-synced Lookahead playback.
   */
  setPacing(stepIntervalMs: number, catchUpThreshold: number = 6): void {
    this.stepIntervalMs = Math.max(10, stepIntervalMs);
    this.catchUpThreshold = Math.max(1, catchUpThreshold);
  }

  get pendingCount(): number {
    return this.pendingWords.length;
  }

  get currentText(): string {
    return (
      this.committedWords.join('') + this.revealedActiveWords.join('')
    );
  }

  /**
   * Updates the queue target to `nextText` using LCP word diffing against what
   * is already displayed. Returns the snapshot to render immediately.
   */
  update(
    nextText: string,
    lang: string,
    options: { mode: 'instant' | 'smooth'; isFinal: boolean },
  ): AdaptiveRevealSnapshot {
    if (!nextText) {
      this.reset();
      return this.snapshot();
    }

    // Ignore identical target updates so an in-progress smooth reveal never flickers/restarts.
    if (
      options.mode === 'smooth' &&
      !options.isFinal &&
      nextText === this.lastTargetText
    ) {
      return this.snapshot();
    }
    this.lastTargetText = nextText;

    const displayed = this.currentText;
    const diff = diffWordsLcp(displayed, nextText, lang);

    if (options.mode === 'instant' || options.isFinal) {
      this.committedWords = [...diff.committedWords, ...diff.activeWords];
      this.revealedActiveWords = [];
      this.pendingWords = [];
      this.lastStepAt = this.now();
      return {
        committed: diff.committed,
        active: diff.active,
        fullText: nextText,
        pendingCount: 0,
        isRevealing: false,
      };
    }

    this.committedWords = diff.committedWords;
    this.revealedActiveWords = [];
    this.pendingWords = diff.activeWords;

    // Catch-up: if the queue is already backed up, release immediately.
    if (this.pendingWords.length > this.catchUpThreshold) {
      this.consume(this.catchUpBatchSize);
      this.lastStepAt = this.now();
    } else if (displayed.length === 0 && this.pendingWords.length > 0) {
      // Reveal the very first word immediately for lowest perceived TTFT.
      this.consume(1);
      this.lastStepAt = this.now();
    }

    return this.snapshot();
  }

  /**
   * Advances the reveal queue if enough time has elapsed. Returns `null` when
   * nothing changed on this frame.
   */
  tick(timestamp: number = this.now()): AdaptiveRevealSnapshot | null {
    if (this.pendingWords.length === 0) {
      return null;
    }

    const elapsed = timestamp - this.lastStepAt;
    if (this.lastStepAt >= 0 && elapsed < this.stepIntervalMs) {
      return null;
    }

    const batchSize =
      this.pendingWords.length > this.catchUpThreshold
        ? this.catchUpBatchSize
        : 1;
    this.consume(batchSize);
    this.lastStepAt = timestamp;
    return this.snapshot();
  }

  flush(): AdaptiveRevealSnapshot {
    if (this.pendingWords.length > 0) {
      this.revealedActiveWords.push(...this.pendingWords);
      this.pendingWords = [];
    }
    return this.snapshot();
  }

  reset(): void {
    this.committedWords = [];
    this.revealedActiveWords = [];
    this.pendingWords = [];
    this.lastStepAt = -1;
    this.lastTargetText = '';
  }

  private consume(count: number): void {
    // Commit previously revealed words first so they stay pinned at opacity: 1
    // and only the newly arriving word(s) animate in (zero full-line flicker).
    if (this.revealedActiveWords.length > 0) {
      this.committedWords.push(...this.revealedActiveWords);
      this.revealedActiveWords = [];
    }

    let emittedVisible = 0;
    while (this.pendingWords.length > 0 && emittedVisible < count) {
      const next = this.pendingWords.shift()!;
      this.revealedActiveWords.push(next);
      if (next.trim().length > 0) {
        emittedVisible += 1;
      }
    }
    // Attach trailing whitespace immediately so we never spend a timed tick on an invisible space.
    while (this.pendingWords.length > 0 && this.pendingWords[0].trim().length === 0) {
      this.revealedActiveWords.push(this.pendingWords.shift()!);
    }
  }

  private snapshot(): AdaptiveRevealSnapshot {
    const committed = this.committedWords.join('');
    const active = this.revealedActiveWords.join('');
    return {
      committed,
      active,
      fullText: committed + active,
      pendingCount: this.pendingWords.length,
      isRevealing: this.pendingWords.length > 0,
    };
  }
}
