import { describe, expect, it } from 'vitest';
import { DEFAULT_PCM_FRAME_SIZE, TARGET_SAMPLE_RATE } from '../src/audio/constants';
import { PcmChunker } from '../src/audio/pcmChunker';
import { SilenceKeepAliveGate } from '../src/audio/vad';
import {
  MaxUtteranceTracker,
  SequenceGuard,
  SpeculativeTranslationPipeline,
  type TranslationStageResult,
} from '../src/services/speculativeTranslator';

describe('PcmChunker (100 ms @ 16 kHz)', () => {
  it('(a) emits exact 1,600-sample (3,200-byte) Int16 PCM chunks across 128-sample blocks', () => {
    const chunker = new PcmChunker(DEFAULT_PCM_FRAME_SIZE, TARGET_SAMPLE_RATE);
    expect(DEFAULT_PCM_FRAME_SIZE).toBe(1600);

    const emitted: Array<{ length: number; byteLength: number; sampleRate: number; rms: number }> = [];
    const block = new Float32Array(128).fill(0.5);

    // 25 blocks × 128 samples = 3,200 samples -> exactly 2 chunks of 1,600 samples.
    for (let i = 0; i < 25; i++) {
      const chunks = chunker.push(block);
      for (const chunk of chunks) {
        emitted.push({
          length: chunk.samples.length,
          byteLength: chunk.samples.byteLength,
          sampleRate: chunk.sampleRate,
          rms: chunk.rms,
        });
      }
    }

    expect(emitted).toHaveLength(2);
    for (const chunk of emitted) {
      expect(chunk.length).toBe(1600);
      expect(chunk.byteLength).toBe(3200);
      expect(chunk.sampleRate).toBe(16000);
      expect(chunk.rms).toBeCloseTo(0.5, 4);
    }
    expect(chunker.pendingSamples).toBe(0);
  });
});

describe('SequenceGuard & Out-of-order protection', () => {
  it('(b) drops stale responses with older sequenceId and never overwrites newer text', () => {
    const guard = new SequenceGuard();
    const s1 = guard.nextSequenceId();
    const s2 = guard.nextSequenceId();
    const s3 = guard.nextSequenceId();

    expect(guard.accept(s2)).toBe(true);
    expect(guard.latestSequenceId).toBe(s2);

    // Late response from s1 must be rejected.
    expect(guard.accept(s1)).toBe(false);
    expect(guard.latestSequenceId).toBe(s2);

    // Newer response s3 is accepted.
    expect(guard.accept(s3)).toBe(true);
    expect(guard.latestSequenceId).toBe(s3);
  });

  it('(b) SpeculativeTranslationPipeline ignores stale interim that resolves after final', async () => {
    const results: TranslationStageResult[] = [];
    let resolveStaleInterim!: (value: string) => void;
    let clock = 1000;

    const pipeline = new SpeculativeTranslationPipeline({
      interimThrottleMs: 0,
      now: () => clock,
      translateInterim: () =>
        new Promise<string>((resolve) => {
          resolveStaleInterim = resolve;
        }),
      translateFinal: async (_text, _ctx) => {
        clock += 180;
        return 'ประโยคสุดท้าย';
      },
      onResult: (res) => {
        results.push(res);
      },
    });

    // Dispatch interim (gets sequenceId = 1, resolves later).
    pipeline.submitInterim('utt-1', 'テスト中', 1000);

    // Final arrives and resolves immediately (gets sequenceId = 2).
    await pipeline.submitFinal('utt-1', 'テスト完了', 1050);

    // Now the stale interim finally resolves — must be ignored!
    resolveStaleInterim('คำแปลเก่า');
    await Promise.resolve();
    await Promise.resolve();

    expect(results).toHaveLength(1);
    expect(results[0].translatedText).toBe('ประโยคสุดท้าย');
    expect(results[0].isFinal).toBe(true);
    expect(results[0].utteranceId).toBe('utt-1');
    expect(results[0].latencyMs).toBeGreaterThanOrEqual(0);
  });
});

describe('SpeculativeTranslationPipeline AbortController cancellation', () => {
  it('(c) aborts in-flight interim translation when a newer interim arrives back-to-back', async () => {
    const abortedCalls: string[] = [];
    const results: TranslationStageResult[] = [];
    const resolvers = new Map<string, (value: string) => void>();

    const pipeline = new SpeculativeTranslationPipeline({
      interimThrottleMs: 0,
      translateInterim: (text, signal) =>
        new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => {
            abortedCalls.push(text);
          });
          resolvers.set(text, resolve);
        }),
      translateFinal: async () => '',
      onResult: (res) => {
        results.push(res);
      },
    });

    pipeline.submitInterim('utt-1', 'こんに', 1000);
    pipeline.submitInterim('utt-1', 'こんにちは', 1050);

    expect(abortedCalls).toEqual(['こんに']);

    // Resolve the superseded call anyway — must not emit.
    resolvers.get('こんに')?.('สวัส...');
    resolvers.get('こんにちは')?.('สวัสดี');
    await Promise.resolve();
    await Promise.resolve();

    expect(results).toHaveLength(1);
    expect(results[0].sourceText).toBe('こんにちは');
    expect(results[0].translatedText).toBe('สวัสดี');
  });
});

describe('MaxUtteranceTracker & SilenceKeepAliveGate', () => {
  it('(d) forces soft-finalize once continuous speech reaches 5,000 ms and rotates utteranceId', () => {
    const tracker = new MaxUtteranceTracker(5000, 'utt');

    const start = tracker.feed(0, true);
    expect(start.shouldForceFinalize).toBe(false);
    expect(start.utteranceId).toBe('utt-1');

    const mid = tracker.feed(4999, true);
    expect(mid.shouldForceFinalize).toBe(false);
    expect(mid.utteranceId).toBe('utt-1');

    const cap = tracker.feed(5000, true);
    expect(cap.shouldForceFinalize).toBe(true);
    expect(cap.utteranceId).toBe('utt-1');
    expect(cap.durationMs).toBe(5000);

    const next = tracker.feed(5100, true);
    expect(next.shouldForceFinalize).toBe(false);
    expect(next.utteranceId).toBe('utt-2');
  });

  it('switches to periodic silence keep-alive after >2,000 ms of silence without dropping audio immediately', () => {
    const gate = new SilenceKeepAliveGate({
      silenceThreshold: 0.004,
      keepAliveAfterMs: 2000,
      keepAliveIntervalMs: 1000,
    });

    // First 2000 ms of silence still forwards trailing audio.
    const d1 = gate.process(0.001, 2000);
    expect(d1.shouldForwardAudio).toBe(true);
    expect(d1.shouldSendKeepAlive).toBe(false);

    // Next 1000 ms crosses >2s silence threshold -> send keep-alive instead of closing socket.
    const d2 = gate.process(0.001, 1000);
    expect(d2.shouldForwardAudio).toBe(false);
    expect(d2.shouldSendKeepAlive).toBe(true);

    // Resuming speech resets silence timer immediately.
    const d3 = gate.process(0.02, 100);
    expect(d3.isSpeech).toBe(true);
    expect(d3.shouldForwardAudio).toBe(true);
    expect(d3.silentDurationMs).toBe(0);
  });
});
