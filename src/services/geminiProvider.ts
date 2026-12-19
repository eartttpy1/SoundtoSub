import { arrayBufferToBase64, encodePcm16ToWav } from '../audio/wav';
import {
  SYNC_PROFILE_CONFIG,
  type GlossaryEntry,
  type SubtitlePayload,
  type UserSettings,
} from '../types/messages';
import { RollingContextBuffer } from './rollingContext';
import { SequenceGuard } from './speculativeTranslator';
import {
  DeltaThrottler,
  SseLineParser,
  extractPartialSubtitleFields,
} from './sseParser';
import type {
  AudioChunk,
  ProviderCallbacks,
  TranslateStreamCallback,
  TranslateStreamInput,
  TranslationAudioProvider,
} from './types';

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const CONTEXT_WINDOW_SIZE = 3;
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const STREAM_THROTTLE_MS = 20;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 15_000;
const MAX_RATE_LIMIT_COOLDOWN_MS = 120_000;

interface ParsedSubtitleResponse {
  sourceText: string;
  translatedText: string;
}

interface GeminiResponsePart {
  text?: string;
  thought?: boolean;
}

interface GeminiErrorDetail {
  retryDelay?: string;
}

interface GeminiGenerateContentResponse {
  candidates?: Array<{
    content?: {
      parts?: GeminiResponsePart[];
    };
  }>;
  error?: {
    code?: number;
    message?: string;
    details?: GeminiErrorDetail[];
  };
}

export interface GeminiProviderOptions {
  model?: string;
  contextSize?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function normalizeGlossary(glossary: readonly GlossaryEntry[]): GlossaryEntry[] {
  return glossary
    .map((entry) => ({
      source: entry.source.trim(),
      target: entry.target.trim(),
    }))
    .filter((entry) => entry.source.length > 0 && entry.target.length > 0);
}

const LANGUAGE_NAMES: Record<string, string> = {
  ja: 'Japanese',
  th: 'Thai',
  en: 'English',
  hi: 'Hindi',
  zh: 'Chinese',
  ko: 'Korean',
  auto: 'the spoken language',
};

function describeLanguage(code: string): string {
  const normalized = code.trim().toLowerCase();
  const name = LANGUAGE_NAMES[normalized];
  if (!name) {
    return `"${code}"`;
  }
  return normalized === 'auto' ? name : `${name} (${normalized})`;
}

function buildFastInterimInstruction(settings: UserSettings): string {
  const sourceDesc = describeLanguage(settings.sourceLang);
  const targetDesc = describeLanguage(settings.targetLang);
  return [
    `Fast live subtitle draft: transcribe ${sourceDesc} audio and translate concisely into ${targetDesc}.`,
    `Return ONLY JSON: {"sourceText":"...","translatedText":"..."}. If no speech, return {"sourceText":"","translatedText":""}.`,
  ].join(' ');
}

function buildSystemInstruction(
  settings: UserSettings,
  contextBuffer: RollingContextBuffer,
): string {
  const isAutoDetect = settings.sourceLang.trim().toLowerCase() === 'auto';
  const sourceLabel = isAutoDetect
    ? 'SRC'
    : settings.sourceLang.trim().toUpperCase() || 'SRC';
  const targetLabel = settings.targetLang.trim().toUpperCase() || 'TGT';
  const sourceDesc = describeLanguage(settings.sourceLang);
  const targetDesc = describeLanguage(settings.targetLang);

  const lines: string[] = [
    `You are a real-time speech transcription and translation engine.`,
    isAutoDetect
      ? `Listen to the provided audio clip, automatically detect the spoken language, transcribe what is actually spoken in its native script, then translate it naturally into ${targetDesc}.`
      : `Listen to the provided audio clip in ${sourceDesc} and transcribe what is actually spoken, then translate it naturally into ${targetDesc}.`,
    `Use natural, concise subtitle phrasing suitable for watching video/anime/movies/streams.`,
    `Respond ONLY with a valid JSON object matching this exact schema: {"sourceText":"...","translatedText":"..."}.`,
    `If the audio contains only silence, music, sound effects, or unintelligible noise with no spoken dialogue, return {"sourceText":"","translatedText":""}.`,
    `Do not invent dialogue, do not add explanations, and do not wrap output in markdown fences.`,
  ];

  if (settings.sourceLang.trim().toLowerCase() === 'hi') {
    lines.push(
      `For Hindi speech, transcribe spoken words accurately in Devanagari script (keeping common embedded English terms natural if spoken) before translating into ${targetDesc}.`,
    );
  }

  const glossary = normalizeGlossary(settings.glossary);
  if (glossary.length > 0) {
    lines.push('');
    lines.push('Mandatory Glossary (always apply these exact translations/names when heard):');
    for (const term of glossary) {
      lines.push(`- ${term.source} => ${term.target}`);
    }
  }

  const recentContext = contextBuffer.formatForPrompt(sourceLabel, targetLabel);
  if (recentContext.length > 0) {
    lines.push('');
    lines.push('Recent conversation context (for continuity, pronouns, and tone only — do NOT re-output these lines):');
    lines.push(recentContext);
  }

  return lines.join('\n');
}

function extractJsonText(raw: string): string {
  const trimmed = raw.trim();
  const unfenced = trimmed.startsWith('```')
    ? trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
    : trimmed;

  if (unfenced.startsWith('{') && unfenced.endsWith('}')) {
    return unfenced;
  }

  const firstBrace = unfenced.indexOf('{');
  const lastBrace = unfenced.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return unfenced.slice(firstBrace, lastBrace + 1);
  }
  return unfenced;
}

function parseSubtitleJson(rawText: string): {
  parsed: ParsedSubtitleResponse | null;
  parseFailed: boolean;
} {
  const cleaned = extractJsonText(rawText);
  if (!cleaned) {
    return { parsed: null, parseFailed: false };
  }

  try {
    const parsed: unknown = JSON.parse(cleaned);
    if (typeof parsed !== 'object' || parsed === null) {
      return { parsed: null, parseFailed: true };
    }
    const record = parsed as Record<string, unknown>;
    const rawSource =
      typeof record.sourceText === 'string'
        ? record.sourceText
        : typeof record.source === 'string'
          ? record.source
          : '';
    const rawTranslated =
      typeof record.translatedText === 'string'
        ? record.translatedText
        : typeof record.translated === 'string'
          ? record.translated
          : typeof record.translation === 'string'
            ? record.translation
            : '';

    const sourceText = rawSource.trim();
    const translatedText = rawTranslated.trim();

    if (!sourceText && !translatedText) {
      return { parsed: null, parseFailed: false };
    }
    return { parsed: { sourceText, translatedText }, parseFailed: false };
  } catch {
    return { parsed: null, parseFailed: true };
  }
}

function parseRetryDelayMs(
  retryAfterHeader: string | null,
  details?: GeminiErrorDetail[],
): number {
  if (retryAfterHeader) {
    const seconds = Number(retryAfterHeader.trim());
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(MAX_RATE_LIMIT_COOLDOWN_MS, Math.ceil(seconds * 1000));
    }
  }

  if (Array.isArray(details)) {
    for (const detail of details) {
      if (typeof detail?.retryDelay === 'string') {
        const match = /^(\d+(?:\.\d+)?)s$/i.exec(detail.retryDelay.trim());
        if (match) {
          const ms = Math.ceil(Number(match[1]) * 1000);
          if (ms > 0) {
            return Math.min(MAX_RATE_LIMIT_COOLDOWN_MS, ms);
          }
        }
      }
    }
  }

  return DEFAULT_RATE_LIMIT_COOLDOWN_MS;
}

function describeHttpError(
  status: number,
  apiMessage?: string,
  cooldownMs?: number,
): string {
  const lowerMessage = apiMessage?.toLowerCase() ?? '';
  if (
    status === 401 ||
    status === 403 ||
    (status === 400 && lowerMessage.includes('api key'))
  ) {
    return 'Gemini API key is invalid or rejected. Please verify your API key in Options.';
  }
  if (status === 400 && apiMessage) {
    return `Gemini request error (400): ${apiMessage}`;
  }
  if (status === 429) {
    const waitSec = cooldownMs ? Math.ceil(cooldownMs / 1000) : 15;
    const hint = apiMessage ? ` (${apiMessage.slice(0, 120)})` : '';
    return `Gemini quota/rate limit (429). Pausing requests for ${waitSec}s.${hint}`;
  }
  if (status === 503) {
    return 'Gemini is temporarily overloaded (503). Waiting for the next utterance...';
  }
  return apiMessage
    ? `Gemini API error (${status}): ${apiMessage}`
    : `Gemini API request failed with HTTP ${status}.`;
}

/**
 * Client-side BYOK Gemini Flash provider using the REST generateContent API.
 * Audio chunks are sent directly from the browser using the user's API key
 * stored in chrome.storage.local (passed via `x-goog-api-key` header).
 */
export class GeminiProvider implements TranslationAudioProvider {
  readonly name = 'gemini';

  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly contextBuffer: RollingContextBuffer;
  private readonly sequenceGuard = new SequenceGuard();

  private settings: UserSettings | null = null;
  private callbacks: ProviderCallbacks | null = null;
  private connected = false;

  private activeUtteranceId: string | null = null;
  private activeInterimController: AbortController | null = null;
  private lastInterimSentAt = 0;
  private utteranceCounter = 0;
  private requestQueue: Promise<void> = Promise.resolve();
  private abortControllers = new Set<AbortController>();
  private latestInterimGeneration = 0;
  private disconnected = false;
  private hasReportedError = false;
  private cooldownUntil = 0;

  constructor(options?: GeminiProviderOptions) {
    this.model = options?.model ?? DEFAULT_GEMINI_MODEL;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.fetchImpl = options?.fetchImpl ?? fetch.bind(globalThis);
    this.contextBuffer = new RollingContextBuffer(
      options?.contextSize ?? CONTEXT_WINDOW_SIZE,
    );
  }

  async connect(settings: UserSettings, callbacks: ProviderCallbacks): Promise<void> {
    this.settings = settings;
    this.callbacks = callbacks;
    this.disconnected = false;
    this.hasReportedError = false;
    this.cooldownUntil = 0;
    this.lastInterimSentAt = 0;
    this.sequenceGuard.reset();

    const apiKey = settings.apiKey.trim();
    if (!apiKey) {
      this.connected = false;
      callbacks.onStatus(
        'error',
        undefined,
        'Gemini API key is missing. Open Options and add your BYOK API key.',
      );
      return;
    }

    this.connected = true;
    callbacks.onStatus('capturing', `Connected to Gemini (${this.model}).`);
  }

  updateSettings(settings: UserSettings): void {
    const prevLangPair = this.settings
      ? `${this.settings.sourceLang}->${this.settings.targetLang}`
      : '';
    const nextLangPair = `${settings.sourceLang}->${settings.targetLang}`;
    this.settings = settings;

    if (prevLangPair && prevLangPair !== nextLangPair) {
      this.contextBuffer.clear();
    }
  }

  async sendAudioChunk(chunk: AudioChunk): Promise<void> {
    if (!this.connected || this.disconnected || !this.settings || !this.callbacks) {
      return;
    }

    if (Date.now() < this.cooldownUntil) {
      return;
    }

    const utteranceId = this.getOrCreateUtteranceId();
    const isInterim = !chunk.isFinal;
    const throttleMs =
      SYNC_PROFILE_CONFIG[this.settings.syncProfile ?? 'balanced'].interimThrottleMs;

    if (isInterim) {
      if (Date.now() - this.lastInterimSentAt < throttleMs) {
        return;
      }
      this.lastInterimSentAt = Date.now();
      // Abort any superseded in-flight interim request immediately.
      if (this.activeInterimController) {
        this.activeInterimController.abort();
        this.activeInterimController = null;
      }
    }

    const sequenceId = this.sequenceGuard.nextSequenceId();
    const interimGeneration = isInterim ? ++this.latestInterimGeneration : 0;

    if (chunk.isFinal) {
      if (this.activeInterimController) {
        this.activeInterimController.abort();
        this.activeInterimController = null;
      }
      // Finalized utterance supersedes any queued interim for the same utterance.
      this.latestInterimGeneration += 1;
      this.activeUtteranceId = null;
    }

    const task = async (): Promise<void> => {
      if (this.disconnected || !this.connected) {
        return;
      }
      if (isInterim && interimGeneration !== this.latestInterimGeneration) {
        return;
      }
      await this.transcribeAndEmit(chunk, utteranceId, sequenceId);
    };

    if (isInterim) {
      void task();
      return;
    }

    this.requestQueue = this.requestQueue.then(task, task);
    return this.requestQueue;
  }

  async flush(): Promise<void> {
    await this.requestQueue;
  }

  async disconnect(): Promise<void> {
    this.disconnected = true;
    this.connected = false;
    this.activeUtteranceId = null;

    if (this.activeInterimController) {
      this.activeInterimController.abort();
      this.activeInterimController = null;
    }

    for (const controller of this.abortControllers) {
      controller.abort();
    }
    this.abortControllers.clear();

    await this.requestQueue.catch(() => undefined);
    this.contextBuffer.clear();
    this.sequenceGuard.reset();
  }

  private getOrCreateUtteranceId(): string {
    if (!this.activeUtteranceId) {
      this.utteranceCounter += 1;
      this.activeUtteranceId = `gemini-${Date.now()}-${this.utteranceCounter}`;
    }
    return this.activeUtteranceId;
  }

  async translateStream(
    input: TranslateStreamInput,
    signal: AbortSignal,
    onDelta: TranslateStreamCallback,
  ): Promise<void> {
    const settings = this.settings;
    if (!settings) {
      return;
    }
    const apiKey = settings.apiKey.trim();
    if (!apiKey) {
      return;
    }

    const startedAt = Date.now();
    const endpoint = `${GEMINI_API_BASE_URL}/${encodeURIComponent(this.model)}:streamGenerateContent?alt=sse`;
    const systemInstruction = input.isFinal
      ? [
          `Translate ${describeLanguage(settings.sourceLang)} subtitle text naturally into ${describeLanguage(settings.targetLang)}.`,
          input.contextPrompt ? `Context:\n${input.contextPrompt}` : '',
          `Return ONLY the translated text without quotes or explanations.`,
        ]
          .filter(Boolean)
          .join('\n')
      : `Quick live draft translation from ${describeLanguage(settings.sourceLang)} to ${describeLanguage(settings.targetLang)}. Return ONLY the translated text.`;

    const response = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents: [{ role: 'user', parts: [{ text: input.sourceText }] }],
        generationConfig: { temperature: 0.2 },
      }),
      signal,
    });

    if (!response.ok || !response.body) {
      return;
    }

    let accumulated = '';
    let revision = 0;
    let ttftMs: number | undefined;
    const parser = new SseLineParser();
    const decoder = new TextDecoder('utf-8');
    const throttler = new DeltaThrottler<string>(STREAM_THROTTLE_MS, (text) => {
      revision += 1;
      onDelta({
        utteranceId: input.utteranceId,
        sequenceId: input.sequenceId,
        revision,
        sourceText: input.sourceText,
        translatedText: text,
        isStreaming: true,
        isFinal: false,
        ttftMs,
        totalLatencyMs: Math.max(0, Date.now() - startedAt),
        timestamp: startedAt,
      });
    });

    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        const events = parser.push(decoder.decode(value, { stream: true }));
        for (const eventData of events) {
          const sseEvent = extractGeminiSseEvent(eventData);
          if (sseEvent.error) {
            throw new Error(
              describeHttpError(sseEvent.error.code ?? 503, sseEvent.error.message),
            );
          }
          if (!sseEvent.text) {
            continue;
          }
          if (ttftMs === undefined) {
            ttftMs = Math.max(0, Date.now() - startedAt);
          }
          accumulated += sseEvent.text;
          throttler.push(accumulated.trim());
        }
      }

      const trailing = parser.push(decoder.decode());
      for (const eventData of [...trailing, ...parser.flush()]) {
        const sseEvent = extractGeminiSseEvent(eventData);
        if (sseEvent.text) {
          if (ttftMs === undefined) {
            ttftMs = Math.max(0, Date.now() - startedAt);
          }
          accumulated += sseEvent.text;
        }
      }
      throttler.flush();
    } catch (err) {
      throttler.cancel();
      if (signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        return;
      }
      throw err;
    } finally {
      reader.releaseLock();
    }

    if (!signal.aborted && accumulated.trim()) {
      revision += 1;
      onDelta({
        utteranceId: input.utteranceId,
        sequenceId: input.sequenceId,
        revision,
        sourceText: input.sourceText,
        translatedText: accumulated.trim(),
        isStreaming: false,
        isFinal: input.isFinal,
        ttftMs,
        totalLatencyMs: Math.max(0, Date.now() - startedAt),
        timestamp: startedAt,
      });
    }
  }

  private async transcribeAndEmit(
    chunk: AudioChunk,
    utteranceId: string,
    sequenceId: number,
  ): Promise<void> {
    const settings = this.settings;
    const callbacks = this.callbacks;
    if (!settings || !callbacks) {
      return;
    }

    const requestStartedAt = Date.now();

    const apiKey = settings.apiKey.trim();
    if (!apiKey) {
      if (!this.hasReportedError) {
        this.hasReportedError = true;
        callbacks.onStatus(
          'error',
          undefined,
          'Gemini API key is missing. Open Options and add your BYOK API key.',
        );
      }
      return;
    }

    if (Date.now() < this.cooldownUntil) {
      return;
    }

    const wavBuffer = encodePcm16ToWav(chunk.samples, chunk.sampleRate);
    const audioBase64 = arrayBufferToBase64(wavBuffer);
    const systemInstruction = chunk.isFinal
      ? buildSystemInstruction(settings, this.contextBuffer)
      : buildFastInterimInstruction(settings);
    const endpoint = `${GEMINI_API_BASE_URL}/${encodeURIComponent(this.model)}:streamGenerateContent?alt=sse`;

    const controller = new AbortController();
    if (!chunk.isFinal) {
      this.activeInterimController = controller;
    }
    let timedOut = false;
    const timeoutId = globalThis.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    this.abortControllers.add(controller);

    try {
      const response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: systemInstruction }],
          },
          contents: [
            {
              role: 'user',
              parts: [
                {
                  inlineData: {
                    mimeType: 'audio/wav',
                    data: audioBase64,
                  },
                },
                {
                  text: chunk.isFinal
                    ? 'Transcribe and translate this complete utterance.'
                    : 'Transcribe and translate this in-progress utterance.',
                },
              ],
            },
          ],
          generationConfig: {
            temperature: 0.2,
            responseMimeType: 'application/json',
          },
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        let apiMessage: string | undefined;
        let errorDetails: GeminiErrorDetail[] | undefined;
        try {
          const errorBody = (await response.json()) as GeminiGenerateContentResponse;
          apiMessage = errorBody.error?.message;
          errorDetails = errorBody.error?.details;
        } catch {
          apiMessage = undefined;
          errorDetails = undefined;
        }
        let cooldownMs: number | undefined;
        if (response.status === 429) {
          cooldownMs = parseRetryDelayMs(
            response.headers.get('Retry-After'),
            errorDetails,
          );
          this.cooldownUntil = Date.now() + cooldownMs;
        }
        const message = describeHttpError(response.status, apiMessage, cooldownMs);
        this.hasReportedError = true;
        callbacks.onStatus('error', undefined, message);
        return;
      }

      if (!this.sequenceGuard.shouldAccept(sequenceId)) {
        return;
      }

      let rawText = '';
      let revision = 0;
      let ttftMs: number | undefined;
      let lastStreamedSource = '';
      let lastStreamedTranslated = '';

      const emitStreamSnapshot = (src: string, tr: string): void => {
        if (!callbacks.onStreamChunk || controller.signal.aborted) {
          return;
        }
        if (!src && !tr) {
          return;
        }
        if (src === lastStreamedSource && tr === lastStreamedTranslated) {
          return;
        }
        if (!this.sequenceGuard.shouldAccept(sequenceId)) {
          return;
        }
        lastStreamedSource = src;
        lastStreamedTranslated = tr;
        revision += 1;
        callbacks.onStreamChunk({
          type: 'SUBTITLE_STREAM_CHUNK',
          utteranceId,
          sequenceId,
          revision,
          sourceText: src,
          translatedText: tr,
          isStreaming: true,
          isFinal: false,
          durationMs: chunk.durationMs,
          ttftMs,
          totalLatencyMs: Math.max(0, Date.now() - requestStartedAt),
          timestamp: chunk.timestamp,
        });
      };

      const throttler = new DeltaThrottler<{ src: string; tr: string }>(
        STREAM_THROTTLE_MS,
        ({ src, tr }) => emitStreamSnapshot(src, tr),
      );

      if (response.body) {
        const parser = new SseLineParser();
        const decoder = new TextDecoder('utf-8');
        const reader = response.body.getReader();
        let inlineError: { code?: number; message?: string; details?: GeminiErrorDetail[] } | null =
          null;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              break;
            }
            const events = parser.push(decoder.decode(value, { stream: true }));
            for (const eventData of events) {
              const sseEvent = extractGeminiSseEvent(eventData);
              if (sseEvent.error) {
                inlineError = sseEvent.error;
                break;
              }
              if (!sseEvent.text) {
                continue;
              }
              if (ttftMs === undefined) {
                ttftMs = Math.max(0, Date.now() - requestStartedAt);
              }
              rawText += sseEvent.text;
              const partial = extractPartialSubtitleFields(rawText);
              if (partial.sourceText || partial.translatedText) {
                throttler.push({
                  src: partial.sourceText,
                  tr: partial.translatedText,
                });
              }
            }
            if (inlineError) {
              break;
            }
          }

          if (!inlineError) {
            const remaining = parser.push(decoder.decode());
            for (const eventData of [...remaining, ...parser.flush()]) {
              const sseEvent = extractGeminiSseEvent(eventData);
              if (sseEvent.error) {
                inlineError = sseEvent.error;
                break;
              }
              if (sseEvent.text) {
                if (ttftMs === undefined) {
                  ttftMs = Math.max(0, Date.now() - requestStartedAt);
                }
                rawText += sseEvent.text;
              }
            }
            throttler.flush();
          }
        } finally {
          throttler.cancel();
          reader.releaseLock();
        }

        if (inlineError) {
          const code = inlineError.code ?? 503;
          let cooldownMs: number | undefined;
          if (code === 429) {
            cooldownMs = parseRetryDelayMs(null, inlineError.details);
            this.cooldownUntil = Date.now() + cooldownMs;
          }
          const message = describeHttpError(code, inlineError.message, cooldownMs);
          if (code === 503) {
            callbacks.onStatus('capturing', message);
          } else {
            this.hasReportedError = true;
            callbacks.onStatus('error', undefined, message);
          }
          return;
        }
      } else {
        // Fallback for mock fetch implementations without ReadableStream body.
        const data = (await response.json()) as GeminiGenerateContentResponse;
        const parts = data.candidates?.[0]?.content?.parts ?? [];
        rawText = parts
          .filter((part) => part.thought !== true && typeof part.text === 'string')
          .map((part) => part.text ?? '')
          .join('');
        ttftMs = Math.max(0, Date.now() - requestStartedAt);
      }

      const parsedResult = parseSubtitleJson(rawText);
      let parsed = parsedResult.parsed;
      if (!parsed) {
        if (parsedResult.parseFailed) {
          // Recover any valid partial text emitted before the stream truncated.
          const recovered = extractPartialSubtitleFields(rawText);
          if (recovered.sourceText.trim() || recovered.translatedText.trim()) {
            parsed = {
              sourceText: recovered.sourceText.trim(),
              translatedText: recovered.translatedText.trim(),
            };
          } else {
            // Treat malformed/truncated mid-stream chunks (e.g. `{"sourceText": 503`)
            // as transient hiccups instead of blocking live captions with an error.
            callbacks.onStatus(
              'capturing',
              'Gemini stream interrupted — waiting for next utterance...',
            );
            return;
          }
        } else {
          callbacks.onStatus(
            'capturing',
            `Gemini heard no speech in last clip (${(chunk.durationMs / 1000).toFixed(1)}s).`,
          );
          return;
        }
      }

      if (!this.sequenceGuard.accept(sequenceId)) {
        return;
      }

      if (this.hasReportedError) {
        this.hasReportedError = false;
      }
      callbacks.onStatus('capturing', `Connected to Gemini (${this.model}).`);

      const totalLatencyMs = Math.max(0, Date.now() - requestStartedAt);
      revision += 1;

      if (callbacks.onStreamChunk) {
        callbacks.onStreamChunk({
          type: 'SUBTITLE_STREAM_CHUNK',
          utteranceId,
          sequenceId,
          revision,
          sourceText: parsed.sourceText,
          translatedText: parsed.translatedText,
          isStreaming: false,
          isFinal: chunk.isFinal,
          durationMs: chunk.durationMs,
          ttftMs: ttftMs ?? totalLatencyMs,
          totalLatencyMs,
          timestamp: chunk.timestamp,
        });
      }

      const payload: SubtitlePayload = {
        id: utteranceId,
        utteranceId,
        sequenceId,
        durationMs: chunk.durationMs,
        latencyMs: totalLatencyMs,
        sourceText: parsed.sourceText,
        translatedText: parsed.translatedText,
        timestamp: chunk.timestamp,
        isFinal: chunk.isFinal,
      };

      if (chunk.isFinal) {
        this.contextBuffer.push({
          sourceText: parsed.sourceText,
          translatedText: parsed.translatedText,
        });
        callbacks.onFinal(payload);
      } else {
        callbacks.onInterim(payload);
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        if (timedOut && !this.disconnected) {
          this.hasReportedError = true;
          callbacks.onStatus(
            'error',
            undefined,
            'Network timeout contacting Gemini. Please check your internet connection.',
          );
        }
        return;
      }
      if (this.disconnected) {
        return;
      }
      const message =
        err instanceof Error
          ? `Network error contacting Gemini: ${err.message}`
          : 'Network error contacting Gemini.';
      this.hasReportedError = true;
      callbacks.onStatus('error', undefined, message);
    } finally {
      globalThis.clearTimeout(timeoutId);
      if (this.activeInterimController === controller) {
        this.activeInterimController = null;
      }
      this.abortControllers.delete(controller);
    }
  }
}

function extractGeminiSseEvent(jsonData: string): {
  text: string;
  error?: { code?: number; message?: string; details?: GeminiErrorDetail[] };
} {
  try {
    const parsed = JSON.parse(jsonData) as GeminiGenerateContentResponse;
    if (parsed.error) {
      return { text: '', error: parsed.error };
    }
    const parts = parsed.candidates?.[0]?.content?.parts ?? [];
    const text = parts
      .filter((part) => part.thought !== true && typeof part.text === 'string')
      .map((part) => part.text ?? '')
      .join('');
    return { text };
  } catch {
    return { text: '' };
  }
}
