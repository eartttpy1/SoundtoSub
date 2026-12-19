import { describe, expect, it } from 'vitest';
import {
  AdaptiveRevealQueue,
  diffWordsLcp,
  segmentWords,
} from '../src/content/wordSegmenter';
import {
  SseLineParser,
  StreamRevisionGuard,
  extractPartialSubtitleFields,
} from '../src/services/sseParser';

const THAI_COMBINING_MARK_START = /^[\u0E31\u0E34-\u0E3A\u0E47-\u0E4E]/;

describe('Thai/JP wordSegmenter', () => {
  it('(a) segments Thai text with floating vowels and tone marks without detaching combining marks', () => {
    const sample = 'กำลังแปลซับไตเติลให้ดูง่ายขึ้น';
    const words = segmentWords(sample, 'th');

    expect(words.length).toBeGreaterThan(1);
    expect(words.join('')).toBe(sample);

    // No segmented token may start with a Thai combining vowel or tone mark.
    for (const word of words) {
      expect(THAI_COMBINING_MARK_START.test(word)).toBe(false);
    }
  });

  it('(a) segments Japanese text cleanly and preserves exact text on join', () => {
    const sample = '今日はいい天気ですね';
    const words = segmentWords(sample, 'ja');

    expect(words.length).toBeGreaterThan(1);
    expect(words.join('')).toBe(sample);
  });
});

describe('diffWordsLcp', () => {
  it('(b) returns committed prefix and active suffix when text grows incrementally', () => {
    const prev = 'กำลังแปล';
    const next = 'กำลังแปลให้ดูง่ายขึ้น';
    const diff = diffWordsLcp(prev, next, 'th');

    expect(diff.committed).toBe('กำลังแปล');
    expect(diff.active).toBe('ให้ดูง่ายขึ้น');
    expect(diff.committed + diff.active).toBe(next);
  });

  it('(b) splits at exact divergence point when sentence ending flips (e.g. Japanese negation)', () => {
    const prev = '今日は 行く';
    const next = '今日は 行かない';
    const diff = diffWordsLcp(prev, next, 'ja');

    expect(diff.committed.startsWith('今日は ')).toBe(true);
    expect(diff.committed).not.toContain('く');
    expect(diff.active).toContain('ない');
    expect(diff.committed + diff.active).toBe(next);
  });
});

describe('SseLineParser & partial JSON streaming', () => {
  it('(c) reassembles SSE data lines split arbitrarily across packets', () => {
    const parser = new SseLineParser();

    const p1 = parser.push('data: {"candidates":[{"content":{"par');
    expect(p1).toEqual([]);

    const p2 = parser.push('ts":[{"text":"สวัสดี"}]}}]}\r\n\r\nda');
    expect(p2).toEqual(['{"candidates":[{"content":{"parts":[{"text":"สวัสดี"}]}}]}']);

    const p3 = parser.push('ta: {"ok":true}\ndata: [DONE]\n');
    expect(p3).toEqual(['{"ok":true}']);

    expect(parser.flush()).toEqual([]);
  });

  it('extracts partial sourceText and translatedText before closing brace arrives', () => {
    const partial = extractPartialSubtitleFields(
      '{"sourceText":"こんにちは","translatedText":"กำลังแปลซับ',
    );
    expect(partial.sourceText).toBe('こんにちは');
    expect(partial.translatedText).toBe('กำลังแปลซับ');
  });
});

describe('AdaptiveRevealQueue', () => {
  it('(d) accelerates batch reveal when queue exceeds 6 words and flushes immediately on isFinal', () => {
    let clock = 1000;
    const queue = new AdaptiveRevealQueue({
      stepIntervalMs: 35,
      catchUpThreshold: 6,
      catchUpBatchSize: 3,
      now: () => clock,
    });

    const longSentence = 'one two three four five six seven eight nine ten';
    const initial = queue.update(longSentence, 'en', {
      mode: 'smooth',
      isFinal: false,
    });

    // Catch-up rule fires immediately because >6 word/whitespace tokens are queued.
    expect(initial.fullText.length).toBeGreaterThan(0);
    expect(initial.isRevealing).toBe(true);
    const pendingBeforeTick = initial.pendingCount;

    clock += 40;
    const afterTick = queue.tick(clock);
    expect(afterTick).not.toBeNull();
    expect(afterTick!.pendingCount).toBeLessThan(pendingBeforeTick);

    // Finalizing must flush all remaining words immediately with zero queue left.
    const finalized = queue.update(longSentence, 'en', {
      mode: 'smooth',
      isFinal: true,
    });
    expect(finalized.fullText).toBe(longSentence);
    expect(finalized.pendingCount).toBe(0);
    expect(finalized.isRevealing).toBe(false);
  });

  it('(d) reveals full text immediately in instant mode', () => {
    const queue = new AdaptiveRevealQueue();
    const snap = queue.update('กำลังแปลซับไตเติลให้ดูง่ายขึ้น', 'th', {
      mode: 'instant',
      isFinal: false,
    });
    expect(snap.fullText).toBe('กำลังแปลซับไตเติลให้ดูง่ายขึ้น');
    expect(snap.pendingCount).toBe(0);
    expect(snap.isRevealing).toBe(false);
  });
});

describe('StreamRevisionGuard & AbortController cancellation', () => {
  it('(e) drops stale sequenceId and out-of-order revision chunks within the same stream', () => {
    const guard = new StreamRevisionGuard();

    expect(guard.accept(2, 1)).toBe(true);
    expect(guard.accept(2, 2)).toBe(true);

    // Duplicate or older revision inside same sequenceId -> rejected.
    expect(guard.accept(2, 2)).toBe(false);
    expect(guard.accept(2, 1)).toBe(false);

    // Any chunk from an older sequenceId -> rejected.
    expect(guard.accept(1, 99)).toBe(false);

    // Newer sequenceId resets revision cleanly starting from 1 (or 0).
    expect(guard.accept(3, 1)).toBe(true);
    expect(guard.sequenceId).toBe(3);
    expect(guard.revision).toBe(1);
  });

  it('(e) AbortController prevents aborted stream chunks from passing guard after newer sequenceId starts', () => {
    const guard = new StreamRevisionGuard();
    const c1 = new AbortController();
    const c2 = new AbortController();
    const accepted: string[] = [];

    const onChunk = (
      controller: AbortController,
      seq: number,
      rev: number,
      text: string,
    ) => {
      if (controller.signal.aborted) {
        return;
      }
      if (!guard.accept(seq, rev)) {
        return;
      }
      accepted.push(text);
    };

    onChunk(c1, 1, 1, 'old-1');
    c1.abort(); // Newer request supersedes c1.
    onChunk(c2, 2, 1, 'new-1');

    // Late chunks from cancelled/stale stream must be discarded.
    onChunk(c1, 1, 2, 'old-2');
    onChunk(c2, 2, 1, 'dup-new-1');
    onChunk(c2, 2, 2, 'new-2');

    expect(accepted).toEqual(['old-1', 'new-1', 'new-2']);
  });
});
