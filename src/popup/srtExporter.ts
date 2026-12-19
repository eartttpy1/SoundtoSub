import type { SubtitlePayload } from '../types/messages';

export interface SrtCueOptions {
  dualSub?: boolean;
  defaultDurationMs?: number; // default 3000
}

const DEFAULT_DURATION_MS = 3000;

/**
 * Formats non-negative milliseconds as an SRT timestamp (`HH:MM:SS,mmm`).
 * Negative or non-finite values are clamped to `0`.
 */
export function formatSrtTimestamp(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;

  const hours = Math.floor(safeMs / 3_600_000);
  const minutes = Math.floor((safeMs % 3_600_000) / 60_000);
  const seconds = Math.floor((safeMs % 60_000) / 1_000);
  const millis = safeMs % 1_000;

  return (
    `${String(hours).padStart(2, '0')}:` +
    `${String(minutes).padStart(2, '0')}:` +
    `${String(seconds).padStart(2, '0')},` +
    `${String(millis).padStart(3, '0')}`
  );
}

/**
 * Exports finalized subtitle payloads into standard SubRip (`.srt`) format.
 * Returns an empty string when no finalized cues with text remain.
 */
export function exportSubtitlesToSrt(
  subtitles: readonly SubtitlePayload[],
  options?: SrtCueOptions,
): string {
  const dualSub = options?.dualSub ?? true;
  const rawDuration = options?.defaultDurationMs ?? DEFAULT_DURATION_MS;
  const defaultDurationMs =
    Number.isFinite(rawDuration) && rawDuration > 0
      ? Math.floor(rawDuration)
      : DEFAULT_DURATION_MS;

  const prepared = subtitles
    .filter((cue) => cue.isFinal !== false)
    .map((cue, originalIndex) => {
      const source = cue.sourceText.trim();
      const translated = cue.translatedText.trim();
      const text =
        dualSub && source && translated
          ? `${source}\n${translated}`
          : translated || source;
      const startMs = Number.isFinite(cue.timestamp)
        ? Math.max(0, Math.floor(cue.timestamp))
        : 0;
      return { startMs, text, originalIndex };
    })
    .filter((cue) => cue.text.length > 0)
    .sort((a, b) => a.startMs - b.startMs || a.originalIndex - b.originalIndex);

  if (prepared.length === 0) {
    return '';
  }

  const blocks = prepared.map((cue, index) => {
    const nextCue = prepared[index + 1];
    const maxEnd = cue.startMs + defaultDurationMs;
    const rawEnd = nextCue ? Math.min(nextCue.startMs, maxEnd) : maxEnd;
    const endMs = Math.max(cue.startMs + 1, rawEnd);

    const startLabel = formatSrtTimestamp(cue.startMs);
    const endLabel = formatSrtTimestamp(endMs);

    return `${index + 1}\n${startLabel} --> ${endLabel}\n${cue.text}`;
  });

  return blocks.join('\n\n');
}
