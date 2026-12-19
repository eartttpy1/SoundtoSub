import { describe, expect, it } from 'vitest';
import {
  RollingContextBuffer,
  type ContextEntry,
} from '../src/services/rollingContext';

describe('RollingContextBuffer', () => {
  it('starts empty and formats prompt as empty string', () => {
    const buffer = new RollingContextBuffer();
    expect(buffer.getEntries()).toEqual([]);
    expect(buffer.formatForPrompt()).toBe('');
  });

  it('defaults to max size of 3 and evicts oldest entries in FIFO order', () => {
    const buffer = new RollingContextBuffer();
    const entries: ContextEntry[] = [
      { sourceText: '一', translatedText: 'หนึ่ง' },
      { sourceText: '二', translatedText: 'สอง' },
      { sourceText: '三', translatedText: 'สาม' },
      { sourceText: '四', translatedText: 'สี่' },
    ];

    for (const entry of entries) {
      buffer.push(entry);
    }

    expect(buffer.getEntries()).toEqual([
      { sourceText: '二', translatedText: 'สอง' },
      { sourceText: '三', translatedText: 'สาม' },
      { sourceText: '四', translatedText: 'สี่' },
    ]);
  });

  it('supports custom max size with FIFO eviction', () => {
    const buffer = new RollingContextBuffer(2);
    buffer.push({ sourceText: 'おはよう', translatedText: 'อรุณสวัสดิ์' });
    buffer.push({ sourceText: 'こんにちは', translatedText: 'สวัสดี' });
    buffer.push({ sourceText: 'こんばんは', translatedText: 'สวัสดีตอนเย็น' });

    expect(buffer.getEntries()).toEqual([
      { sourceText: 'こんにちは', translatedText: 'สวัสดี' },
      { sourceText: 'こんばんは', translatedText: 'สวัสดีตอนเย็น' },
    ]);

    const single = new RollingContextBuffer(1);
    single.push({ sourceText: 'A', translatedText: 'ก' });
    single.push({ sourceText: 'B', translatedText: 'ข' });
    expect(single.getEntries()).toEqual([{ sourceText: 'B', translatedText: 'ข' }]);
  });

  it('formats populated entries containing source and translated text in order', () => {
    const buffer = new RollingContextBuffer(3);
    buffer.push({ sourceText: '行くぞ', translatedText: 'ไปกันเถอะ' });
    buffer.push({ sourceText: '待って', translatedText: 'รอก่อน' });

    const formatted = buffer.formatForPrompt();
    expect(formatted).not.toBe('');
    expect(formatted).toContain('行くぞ');
    expect(formatted).toContain('ไปกันเถอะ');
    expect(formatted).toContain('待って');
    expect(formatted).toContain('รอก่อน');
    expect(formatted.indexOf('行くぞ')).toBeLessThan(formatted.indexOf('待って'));
  });

  it('excludes evicted entries from formatForPrompt', () => {
    const buffer = new RollingContextBuffer(2);
    buffer.push({ sourceText: '古い', translatedText: 'เก่า' });
    buffer.push({ sourceText: '次', translatedText: 'ถัดไป' });
    buffer.push({ sourceText: '最新', translatedText: 'ล่าสุด' });

    const formatted = buffer.formatForPrompt();
    expect(formatted).not.toContain('古い');
    expect(formatted).not.toContain('เก่า');
    expect(formatted).toContain('次');
    expect(formatted).toContain('最新');
  });

  it('clears all stored entries', () => {
    const buffer = new RollingContextBuffer();
    buffer.push({ sourceText: 'テスト', translatedText: 'ทดสอบ' });
    expect(buffer.getEntries()).toHaveLength(1);

    buffer.clear();
    expect(buffer.getEntries()).toEqual([]);
    expect(buffer.formatForPrompt()).toBe('');
  });

  it('returns an immutable snapshot from getEntries so callers cannot mutate internal state', () => {
    const buffer = new RollingContextBuffer();
    buffer.push({ sourceText: '元', translatedText: 'ต้นฉบับ' });

    const snapshot = buffer.getEntries() as ContextEntry[];
    snapshot.push({ sourceText: '偽', translatedText: 'ปลอม' });

    expect(buffer.getEntries()).toHaveLength(1);
    expect(buffer.getEntries()).toEqual([
      { sourceText: '元', translatedText: 'ต้นฉบับ' },
    ]);

    const snapshot2 = buffer.getEntries() as ContextEntry[];
    snapshot2.length = 0;

    expect(buffer.getEntries()).toHaveLength(1);
  });
});
