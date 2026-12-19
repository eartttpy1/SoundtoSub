import { arrayBufferToBase64, encodePcm16ToWav } from '../audio/wav';
import type { GlossaryEntry, SubtitlePayload, UserSettings } from '../types/messages';
import { RollingContextBuffer } from './rollingContext';
import type { AudioChunk, ProviderCallbacks, TranslationAudioProvider } from './types';

export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const CONTEXT_WINDOW_SIZE = 3;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

interface ParsedSubtitleResponse {
  sourceText: string;
  translatedText: string;
}

interface GeminiGenerateContentResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
      }>;
    };
  }>;
  error?: {
    message?: string;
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

function buildSystemInstruction(
  settings: UserSettings,
  contextBuffer: RollingContextBuffer,
): string {
  const lines: string[] = [
    `You are a real-time speech transcription and translation engine.`,
    `Listen to the provided audio clip in language "${settings.sourceLang}" and transcribe what is actually spoken, then translate it naturally into language "${settings.targetLang}".`,
    `Use natural, concise subtitle phrasing suitable for watching video/anime/streams.`,
    `Respond ONLY with a valid JSON object matching this exact schema: {"sourceText":"...","translatedText":"..."}.`,
    `If the audio contains only silence, music, sound effects, or unintelligible noise with no spoken dialogue, return {"sourceText":"","translatedText":""}.`,
    `Do not invent dialogue, do not add explanations, and do not wrap output in markdown fences.`,
  ];

  const glossary = normalizeGlossary(settings.glossary);
  if (glossary.length > 0) {
    lines.push('');
    lines.push('Mandatory Glossary (always apply these exact translations/names when heard):');
    for (const term of glossary) {
      lines.push(`- ${term.source} => ${term.target}`);
    }
  }

  const recentContext = contextBuffer.formatForPrompt();
  if (recentContext.length > 0) {
    lines.push('');
    lines.push('Recent conversation context (for continuity, pronouns, and tone only — do NOT re-output these lines):');
    lines.push(recentContext);
  }

  return lines.join('\n');
}

function extractJsonText(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('```')) {
    const withoutStart = trimmed.replace(/^```(?:json)?\s*/i, '');
    return withoutStart.replace(/\s*```$/, '').trim();
  }
  return trimmed;
}

function parseSubtitleJson(rawText: string): ParsedSubtitleResponse | null {
  const cleaned = extractJsonText(rawText);
  if (!cleaned) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(cleaned);
    if (typeof parsed !== 'object' || parsed === null) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    const sourceText = typeof record.sourceText === 'string' ? record.sourceText.trim() : '';
    const translatedText =
      typeof record.translatedText === 'string' ? record.translatedText.trim() : '';

    if (!sourceText && !translatedText) {
      return null;
    }
    return { sourceText, translatedText };
  } catch {
    return null;
  }
}

function describeHttpError(status: number, apiMessage?: string): string {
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
    return 'Gemini quota or rate limit reached (429). Please wait or check your quota.';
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

  private settings: UserSettings | null = null;
  private callbacks: ProviderCallbacks | null = null;
  private connected = false;

  private activeUtteranceId: string | null = null;
  private utteranceCounter = 0;
  private requestQueue: Promise<void> = Promise.resolve();
  private abortControllers = new Set<AbortController>();
  private latestInterimGeneration = 0;
  private disconnected = false;
  private hasReportedError = false;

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

    const utteranceId = this.getOrCreateUtteranceId();
    const isInterim = !chunk.isFinal;
    const interimGeneration = isInterim ? ++this.latestInterimGeneration : 0;

    if (chunk.isFinal) {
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
      await this.transcribeAndEmit(chunk, utteranceId);
    };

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

    for (const controller of this.abortControllers) {
      controller.abort();
    }
    this.abortControllers.clear();

    await this.requestQueue.catch(() => undefined);
    this.contextBuffer.clear();
  }

  private getOrCreateUtteranceId(): string {
    if (!this.activeUtteranceId) {
      this.utteranceCounter += 1;
      this.activeUtteranceId = `gemini-${Date.now()}-${this.utteranceCounter}`;
    }
    return this.activeUtteranceId;
  }

  private async transcribeAndEmit(
    chunk: AudioChunk,
    utteranceId: string,
  ): Promise<void> {
    const settings = this.settings;
    const callbacks = this.callbacks;
    if (!settings || !callbacks) {
      return;
    }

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

    const wavBuffer = encodePcm16ToWav(chunk.samples, chunk.sampleRate);
    const audioBase64 = arrayBufferToBase64(wavBuffer);
    const systemInstruction = buildSystemInstruction(settings, this.contextBuffer);
    const endpoint = `${GEMINI_API_BASE_URL}/${encodeURIComponent(this.model)}:generateContent`;

    const controller = new AbortController();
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
        try {
          const errorBody = (await response.json()) as GeminiGenerateContentResponse;
          apiMessage = errorBody.error?.message;
        } catch {
          apiMessage = undefined;
        }
        const message = describeHttpError(response.status, apiMessage);
        this.hasReportedError = true;
        callbacks.onStatus('error', undefined, message);
        return;
      }

      const data = (await response.json()) as GeminiGenerateContentResponse;
      const rawText =
        data.candidates?.[0]?.content?.parts
          ?.map((part) => part.text ?? '')
          .join('') ?? '';

      const parsed = parseSubtitleJson(rawText);
      if (!parsed) {
        return;
      }

      if (this.hasReportedError) {
        this.hasReportedError = false;
        callbacks.onStatus('capturing', `Connected to Gemini (${this.model}).`);
      }

      const payload: SubtitlePayload = {
        id: utteranceId,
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
      this.abortControllers.delete(controller);
    }
  }
}
