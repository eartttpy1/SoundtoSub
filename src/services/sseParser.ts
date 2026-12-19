/**
 * Incremental Server-Sent Events (SSE) line parser that reassembles packets
 * split arbitrarily across network chunk boundaries.
 */
export class SseLineParser {
  private buffer = '';

  push(chunk: string): string[] {
    this.buffer += chunk;
    const events: string[] = [];

    let newlineIdx = this.buffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const rawLine = this.buffer.slice(0, newlineIdx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newlineIdx + 1);
      const data = this.parseLine(rawLine);
      if (data !== null) {
        events.push(data);
      }
      newlineIdx = this.buffer.indexOf('\n');
    }

    return events;
  }

  flush(): string[] {
    const remaining = this.buffer.replace(/\r$/, '');
    this.buffer = '';
    const data = this.parseLine(remaining);
    return data !== null ? [data] : [];
  }

  reset(): void {
    this.buffer = '';
  }

  private parseLine(line: string): string | null {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(':')) {
      return null;
    }
    if (!trimmed.startsWith('data:')) {
      return null;
    }
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') {
      return null;
    }
    return payload;
  }
}

/**
 * Guards `(sequenceId, revision)` monotonicity for streaming subtitle deltas.
 * - Drops any chunk from an older `sequenceId`.
 * - Within the same `sequenceId`, drops duplicate/out-of-order `revision <= lastRevision`.
 */
export class StreamRevisionGuard {
  private latestSequenceId = 0;
  private latestRevision = -1;

  get sequenceId(): number {
    return this.latestSequenceId;
  }

  get revision(): number {
    return this.latestRevision;
  }

  accept(sequenceId: number, revision: number): boolean {
    if (sequenceId < this.latestSequenceId) {
      return false;
    }
    if (sequenceId === this.latestSequenceId && revision <= this.latestRevision) {
      return false;
    }
    this.latestSequenceId = sequenceId;
    this.latestRevision = revision;
    return true;
  }

  reset(): void {
    this.latestSequenceId = 0;
    this.latestRevision = -1;
  }
}

/**
 * Best-effort incremental extractor for partial JSON objects streamed token-by-token
 * in the schema `{"sourceText":"...","translatedText":"..."}`.
 *
 * Returns whatever string prefixes have arrived so far without waiting for the
 * closing brace, so Thai/Japanese characters appear live as the model emits them.
 */
export function extractPartialSubtitleFields(rawText: string): {
  sourceText: string;
  translatedText: string;
} {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');

  return {
    sourceText: extractPartialJsonStringField(cleaned, 'sourceText'),
    translatedText: extractPartialJsonStringField(cleaned, 'translatedText'),
  };
}

function extractPartialJsonStringField(jsonLike: string, key: string): string {
  const keyPattern = new RegExp(`"${key}"\\s*:\\s*"`);
  const match = keyPattern.exec(jsonLike);
  if (!match) {
    return '';
  }

  const start = match.index + match[0].length;
  let result = '';
  let i = start;

  while (i < jsonLike.length) {
    const ch = jsonLike[i];
    if (ch === '\\') {
      if (i + 1 >= jsonLike.length) {
        // Incomplete escape sequence split across SSE packets — wait for next token.
        break;
      }
      const next = jsonLike[i + 1];
      switch (next) {
        case '"':
          result += '"';
          i += 2;
          break;
        case '\\':
          result += '\\';
          i += 2;
          break;
        case '/':
          result += '/';
          i += 2;
          break;
        case 'n':
          result += '\n';
          i += 2;
          break;
        case 'r':
          result += '\r';
          i += 2;
          break;
        case 't':
          result += '\t';
          i += 2;
          break;
        case 'b':
          result += '\b';
          i += 2;
          break;
        case 'f':
          result += '\f';
          i += 2;
          break;
        case 'u': {
          if (i + 6 > jsonLike.length) {
            return result;
          }
          const hex = jsonLike.slice(i + 2, i + 6);
          const codeUnit = Number.parseInt(hex, 16);
          if (Number.isFinite(codeUnit)) {
            result += String.fromCharCode(codeUnit);
          }
          i += 6;
          break;
        }
        default:
          result += next;
          i += 2;
          break;
      }
      continue;
    }

    if (ch === '"') {
      break;
    }

    result += ch;
    i += 1;
  }

  return result;
}

/**
 * Throttles high-frequency token deltas to ~30-50 ms so Chrome message channels
 * are not flooded while still emitting the very first token immediately.
 */
export class DeltaThrottler<T> {
  private readonly intervalMs: number;
  private readonly onEmit: (value: T) => void;
  private readonly now: () => number;

  private lastEmitAt = 0;
  private pendingValue: T | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    intervalMs: number,
    onEmit: (value: T) => void,
    now: () => number = () => Date.now(),
  ) {
    this.intervalMs = Math.max(0, intervalMs);
    this.onEmit = onEmit;
    this.now = now;
  }

  push(value: T): void {
    const elapsed = this.now() - this.lastEmitAt;
    if (this.lastEmitAt === 0 || this.intervalMs === 0 || elapsed >= this.intervalMs) {
      this.clearTimer();
      this.pendingValue = null;
      this.lastEmitAt = this.now();
      this.onEmit(value);
      return;
    }

    this.pendingValue = value;
    if (this.timer === null) {
      const waitMs = Math.max(0, this.intervalMs - elapsed);
      this.timer = setTimeout(() => {
        this.timer = null;
        if (this.pendingValue !== null) {
          const val = this.pendingValue;
          this.pendingValue = null;
          this.lastEmitAt = this.now();
          this.onEmit(val);
        }
      }, waitMs);
    }
  }

  flush(): void {
    this.clearTimer();
    if (this.pendingValue !== null) {
      const val = this.pendingValue;
      this.pendingValue = null;
      this.lastEmitAt = this.now();
      this.onEmit(val);
    }
  }

  cancel(): void {
    this.clearTimer();
    this.pendingValue = null;
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
