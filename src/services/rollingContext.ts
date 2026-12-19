export interface ContextEntry {
  sourceText: string;
  translatedText: string;
}

const DEFAULT_MAX_CONTEXT_ENTRIES = 3;

/**
 * Fixed-size FIFO buffer of recently finalized source/translation pairs
 * injected into AI prompts to maintain consistent pronouns, tone, and terms.
 */
export class RollingContextBuffer {
  private readonly maxSize: number;
  private entries: ContextEntry[] = [];

  constructor(maxSize: number = DEFAULT_MAX_CONTEXT_ENTRIES) {
    this.maxSize = Number.isFinite(maxSize) ? Math.max(0, Math.floor(maxSize)) : DEFAULT_MAX_CONTEXT_ENTRIES;
  }

  push(entry: ContextEntry): void {
    if (this.maxSize === 0) {
      return;
    }

    this.entries.push({
      sourceText: entry.sourceText,
      translatedText: entry.translatedText,
    });

    while (this.entries.length > this.maxSize) {
      this.entries.shift();
    }
  }

  getEntries(): readonly ContextEntry[] {
    return this.entries.map((entry) => ({ ...entry }));
  }

  formatForPrompt(sourceLabel: string = 'JP', targetLabel: string = 'TH'): string {
    if (this.entries.length === 0) {
      return '';
    }

    return this.entries
      .map(
        (entry, index) =>
          `${index + 1}. ${sourceLabel}: ${entry.sourceText} | ${targetLabel}: ${entry.translatedText}`,
      )
      .join('\n');
  }

  clear(): void {
    this.entries = [];
  }
}
