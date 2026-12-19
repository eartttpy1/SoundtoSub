import { describe, expect, it } from 'vitest';
import {
  exportSubtitlesToSrt,
  formatSrtTimestamp,
} from '../src/popup/srtExporter';
import type { SubtitlePayload } from '../src/types/messages';

function makeCue(
  overrides: Partial<SubtitlePayload> & Pick<SubtitlePayload, 'id' | 'timestamp'>,
): SubtitlePayload {
  return {
    sourceText: 'テスト',
    translatedText: 'ทดสอบ',
    isFinal: true,
    ...overrides,
  };
}

describe('formatSrtTimestamp', () => {
  it('formats zero milliseconds', () => {
    expect(formatSrtTimestamp(0)).toBe('00:00:00,000');
  });

  it('formats sub-second values with zero padding', () => {
    expect(formatSrtTimestamp(5)).toBe('00:00:00,005');
    expect(formatSrtTimestamp(42)).toBe('00:00:00,042');
    expect(formatSrtTimestamp(999)).toBe('00:00:00,999');
  });

  it('formats seconds and minutes', () => {
    expect(formatSrtTimestamp(5_000)).toBe('00:00:05,000');
    expect(formatSrtTimestamp(65_432)).toBe('00:01:05,432');
    expect(formatSrtTimestamp(3_599_999)).toBe('00:59:59,999');
  });

  it('formats hours correctly', () => {
    expect(formatSrtTimestamp(3_600_000)).toBe('01:00:00,000');
    expect(formatSrtTimestamp(3_723_004)).toBe('01:02:03,004');
    expect(formatSrtTimestamp(36_000_000)).toBe('10:00:00,000');
  });

  it('clamps negative timestamps to 00:00:00,000', () => {
    expect(formatSrtTimestamp(-1)).toBe('00:00:00,000');
    expect(formatSrtTimestamp(-123_456)).toBe('00:00:00,000');
  });
});

describe('exportSubtitlesToSrt', () => {
  it('returns empty string for empty input', () => {
    expect(exportSubtitlesToSrt([])).toBe('');
  });

  it('returns empty string when all cues are interim (isFinal: false)', () => {
    const interimOnly: SubtitlePayload[] = [
      makeCue({ id: '1', timestamp: 1000, isFinal: false }),
      makeCue({ id: '2', timestamp: 2000, isFinal: false }),
    ];
    expect(exportSubtitlesToSrt(interimOnly)).toBe('');
  });

  it('filters out interim cues and numbers finalized cues sequentially', () => {
    const cues: SubtitlePayload[] = [
      makeCue({
        id: '1',
        timestamp: 0,
        sourceText: 'おはよう',
        translatedText: 'อรุณสวัสดิ์',
        isFinal: true,
      }),
      makeCue({
        id: '2',
        timestamp: 2000,
        sourceText: '途中...',
        translatedText: 'กำลังพูด...',
        isFinal: false,
      }),
      makeCue({
        id: '3',
        timestamp: 4000,
        sourceText: 'ありがとう',
        translatedText: 'ขอบคุณ',
        isFinal: true,
      }),
    ];

    const srt = exportSubtitlesToSrt(cues, { dualSub: false });
    expect(srt).toBe(
      [
        '1',
        '00:00:00,000 --> 00:00:03,000',
        'อรุณสวัสดิ์',
        '',
        '2',
        '00:00:04,000 --> 00:00:07,000',
        'ขอบคุณ',
      ].join('\n'),
    );
  });

  it('sorts cues by timestamp ascending before numbering and clamping', () => {
    const unsorted: SubtitlePayload[] = [
      makeCue({
        id: 'b',
        timestamp: 5000,
        sourceText: '二番目',
        translatedText: 'ประโยคที่สอง',
      }),
      makeCue({
        id: 'a',
        timestamp: 1000,
        sourceText: '一番目',
        translatedText: 'ประโยคแรก',
      }),
    ];

    const srt = exportSubtitlesToSrt(unsorted, { dualSub: false });
    expect(srt).toBe(
      [
        '1',
        '00:00:01,000 --> 00:00:04,000',
        'ประโยคแรก',
        '',
        '2',
        '00:00:05,000 --> 00:00:08,000',
        'ประโยคที่สอง',
      ].join('\n'),
    );
  });

  it('outputs sourceText and translatedText on separate lines when dualSub is true', () => {
    const cues: SubtitlePayload[] = [
      makeCue({
        id: '1',
        timestamp: 1000,
        sourceText: '五条悟だ',
        translatedText: 'ฉันคือโกะโจ ซาโตรุ',
      }),
    ];

    const srt = exportSubtitlesToSrt(cues, { dualSub: true });
    expect(srt).toBe(
      ['1', '00:00:01,000 --> 00:00:04,000', '五条悟だ', 'ฉันคือโกะโจ ซาโตรุ'].join(
        '\n',
      ),
    );
  });

  it('outputs only translatedText when dualSub is false', () => {
    const cues: SubtitlePayload[] = [
      makeCue({
        id: '1',
        timestamp: 1000,
        sourceText: '五条悟だ',
        translatedText: 'ฉันคือโกะโจ ซาโตรุ',
      }),
    ];

    const srt = exportSubtitlesToSrt(cues, { dualSub: false });
    expect(srt).toBe(
      ['1', '00:00:01,000 --> 00:00:04,000', 'ฉันคือโกะโจ ซาโตรุ'].join('\n'),
    );
    expect(srt).not.toContain('五条悟だ');
  });

  it('clamps end time to the next cue timestamp when cues are closer than defaultDurationMs', () => {
    const cues: SubtitlePayload[] = [
      makeCue({ id: '1', timestamp: 1000, translatedText: 'หนึ่ง' }),
      makeCue({ id: '2', timestamp: 2500, translatedText: 'สอง' }),
      makeCue({ id: '3', timestamp: 10000, translatedText: 'สาม' }),
    ];

    const srt = exportSubtitlesToSrt(cues, { dualSub: false });
    expect(srt).toContain('00:00:01,000 --> 00:00:02,500');
    expect(srt).toContain('00:00:02,500 --> 00:00:05,500');
    expect(srt).toContain('00:00:10,000 --> 00:00:13,000');
  });

  it('uses custom defaultDurationMs', () => {
    const cues: SubtitlePayload[] = [
      makeCue({ id: '1', timestamp: 0, translatedText: 'แรก' }),
      makeCue({ id: '2', timestamp: 4000, translatedText: 'สอง' }),
    ];

    const srt = exportSubtitlesToSrt(cues, {
      dualSub: false,
      defaultDurationMs: 5000,
    });
    expect(srt).toBe(
      [
        '1',
        '00:00:00,000 --> 00:00:04,000',
        'แรก',
        '',
        '2',
        '00:00:04,000 --> 00:00:09,000',
        'สอง',
      ].join('\n'),
    );
  });

  it('falls back gracefully when either sourceText or translatedText is empty', () => {
    const cues: SubtitlePayload[] = [
      makeCue({
        id: '1',
        timestamp: 0,
        sourceText: '日本語のみ',
        translatedText: '',
      }),
      makeCue({
        id: '2',
        timestamp: 4000,
        sourceText: '',
        translatedText: 'มีเฉพาะภาษาไทย',
      }),
    ];

    const dualSrt = exportSubtitlesToSrt(cues, { dualSub: true });
    expect(dualSrt).toBe(
      [
        '1',
        '00:00:00,000 --> 00:00:03,000',
        '日本語のみ',
        '',
        '2',
        '00:00:04,000 --> 00:00:07,000',
        'มีเฉพาะภาษาไทย',
      ].join('\n'),
    );

    const singleSrt = exportSubtitlesToSrt(cues, { dualSub: false });
    expect(singleSrt).toBe(dualSrt);
  });
});
