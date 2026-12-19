import { describe, expect, it, vi } from 'vitest';
import {
  FrameRingBuffer,
  computeSubtitleDisplayDelayMs,
  type CloseableFrame,
} from '../src/content/videoDelayer';
import {
  AdaptiveRevealQueue,
  computeSpeechPaceMs,
} from '../src/content/wordSegmenter';

function makeFrame(timestampMs: number): CloseableFrame & { closed: boolean } {
  const frame = {
    timestampMs,
    closed: false,
    close: vi.fn(() => {
      frame.closed = true;
    }),
  };
  return frame;
}

describe('FrameRingBuffer', () => {
  it('selects the frame matching now - delayMs and closes evicted older frames', () => {
    const buffer = new FrameRingBuffer<CloseableFrame & { closed: boolean }>(1200);
    const f1 = makeFrame(1000);
    const f2 = makeFrame(2000);
    const f3 = makeFrame(3000);
    const f4 = makeFrame(4000);

    buffer.push(f1, 3000);
    buffer.push(f2, 3000);
    buffer.push(f3, 3000);
    buffer.push(f4, 3000);

    // At now = 5200 with 3000ms delay -> target = 2200 -> picks f2 (2000) and closes f1.
    const selected = buffer.selectFrame(5200, 3000);
    expect(selected).toBe(f2);
    expect(f1.closed).toBe(true);
    expect(f2.closed).toBe(false);
    expect(f3.closed).toBe(false);
    expect(f4.closed).toBe(false);
  });

  it('returns null while buffer is still warming up', () => {
    const buffer = new FrameRingBuffer<CloseableFrame & { closed: boolean }>(1200);
    buffer.push(makeFrame(3000), 3000);

    // Target = 4000 - 3000 = 1000 < 3000 -> warming up.
    expect(buffer.selectFrame(4000, 3000)).toBeNull();
  });

  it('closes all remaining frames on clear() to prevent GPU memory leaks', () => {
    const buffer = new FrameRingBuffer<CloseableFrame & { closed: boolean }>(1200);
    const f1 = makeFrame(1000);
    const f2 = makeFrame(2000);
    buffer.push(f1, 3000);
    buffer.push(f2, 3000);

    buffer.clear();
    expect(buffer.size).toBe(0);
    expect(f1.closed).toBe(true);
    expect(f2.closed).toBe(true);
  });
});

describe('computeSubtitleDisplayDelayMs', () => {
  it('delays early AI results so subtitles appear right on lip-sync', () => {
    // Chunk spoken at t=1000, lookahead=3000 -> display at t=4000. AI finished at t=1800.
    expect(computeSubtitleDisplayDelayMs(1000, 3000, 1800)).toBe(2200);
  });

  it('returns 0 when AI finishes after the target display time (no extra lag)', () => {
    expect(computeSubtitleDisplayDelayMs(1000, 3000, 4500)).toBe(0);
  });

  it('returns 0 when lookahead delay is disabled or timestamp is missing', () => {
    expect(computeSubtitleDisplayDelayMs(1000, 0, 1200)).toBe(0);
    expect(computeSubtitleDisplayDelayMs(undefined, 3000, 1200)).toBe(0);
  });
});

describe('speech-duration word pacing', () => {
  it('computes natural per-word pacing across the spoken duration in lookahead mode', () => {
    // 10 words over 3,000 ms -> 3000 * 0.85 / 10 = 255 ms per word.
    expect(computeSpeechPaceMs(3000, 10, true)).toBe(255);
    // Clamps extremely fast bursts to >= 110 ms/word and very slow speech to <= 460 ms/word.
    expect(computeSpeechPaceMs(500, 20, true)).toBe(110);
    expect(computeSpeechPaceMs(8000, 4, true)).toBe(460);
    // Fallback when durationMs is missing.
    expect(computeSpeechPaceMs(undefined, 5, true)).toBe(220);
    expect(computeSpeechPaceMs(undefined, 5, false)).toBe(140);
  });

  it('reveals 1 word per paced interval without burst catch-up when threshold is Infinity', () => {
    let clock = 0;
    const queue = new AdaptiveRevealQueue({ now: () => clock });
    queue.setPacing(250, Number.POSITIVE_INFINITY);

    const start = queue.update('one two three four five six seven eight', 'en', {
      mode: 'smooth',
      isFinal: false,
    });
    // Only the very first visible word (plus its trailing space) renders at t=0.
    expect(start.fullText.trim()).toBe('one');
    expect(start.isRevealing).toBe(true);

    // Too early (100 ms < 250 ms) -> does not advance.
    clock = 100;
    expect(queue.tick(clock)).toBeNull();

    // At 250 ms -> reveals the next visible word (never wastes a tick on whitespace).
    clock = 250;
    const step1 = queue.tick(clock);
    expect(step1?.fullText.trim()).toBe('one two');
    expect(step1?.pendingCount).toBeLessThan(start.pendingCount);
  });
});
