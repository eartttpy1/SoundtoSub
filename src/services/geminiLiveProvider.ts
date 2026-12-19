import { arrayBufferToBase64 } from '../audio/wav';
import {
  SYNC_PROFILE_CONFIG,
  type SubtitlePayload,
  type UserSettings,
} from '../types/messages';
import { RollingContextBuffer } from './rollingContext';
import { MaxUtteranceTracker, SequenceGuard } from './speculativeTranslator';
import type {
  AudioChunk,
  ProviderCallbacks,
  StreamingPcmFrame,
  TranslationAudioProvider,
} from './types';

const GEMINI_LIVE_WS_BASE =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

export interface GeminiLiveProviderOptions {
  model?: string;
  contextSize?: number;
}

interface BidiServerMessage {
  serverContent?: {
    modelTurn?: {
      parts?: Array<{ text?: string }>;
    };
    turnComplete?: boolean;
    interrupted?: boolean;
  };
  setupComplete?: Record<string, unknown>;
}

/**
 * Persistent WebSocket provider for Gemini Multimodal Live API.
 * Streams 100 ms 16 kHz Mono Int16 PCM frames directly over one open socket
 * with silence keep-alive, 5 s max utterance cap, monotonic sequenceId guard,
 * and rolling context.
 */
export class GeminiLiveProvider implements TranslationAudioProvider {
  readonly name = 'gemini-live';

  private readonly model: string;
  private readonly contextBuffer: RollingContextBuffer;
  private readonly sequenceGuard = new SequenceGuard();
  private readonly utteranceTracker = new MaxUtteranceTracker(5000, 'live');

  private socket: WebSocket | null = null;
  private settings: UserSettings | null = null;
  private callbacks: ProviderCallbacks | null = null;
  private ready = false;
  private disconnected = false;
  private turnBuffer = '';
  private turnStartedAt = 0;

  constructor(options?: GeminiLiveProviderOptions) {
    this.model = options?.model ?? 'models/gemini-2.0-flash-live-001';
    this.contextBuffer = new RollingContextBuffer(options?.contextSize ?? 3);
  }

  async connect(settings: UserSettings, callbacks: ProviderCallbacks): Promise<void> {
    this.settings = settings;
    this.callbacks = callbacks;
    this.disconnected = false;
    this.ready = false;
    this.turnBuffer = '';
    this.sequenceGuard.reset();
    this.utteranceTracker.reset();

    const apiKey = settings.apiKey.trim();
    if (!apiKey) {
      callbacks.onStatus(
        'error',
        undefined,
        'Gemini API key is missing. Open Options and add your BYOK API key.',
      );
      return;
    }

    const wsUrl = `${GEMINI_LIVE_WS_BASE}?key=${encodeURIComponent(apiKey)}`;
    const ws = new WebSocket(wsUrl);
    this.socket = ws;

    ws.onopen = () => {
      if (this.disconnected || this.socket !== ws) {
        return;
      }
      const profileCfg =
        SYNC_PROFILE_CONFIG[settings.syncProfile ?? 'balanced'];
      const glossaryLines = settings.glossary
        .filter((g) => g.source.trim() && g.target.trim())
        .map((g) => `- ${g.source.trim()} => ${g.target.trim()}`)
        .join('\n');

      const instruction = [
        `Real-time subtitle engine (${settings.sourceLang} -> ${settings.targetLang}).`,
        `Reply ONLY with JSON {"sourceText":"...","translatedText":"..."}.`,
        `Target endpointing: ${profileCfg.endpointingMs}ms.`,
        glossaryLines ? `Glossary:\n${glossaryLines}` : '',
        this.contextBuffer.formatForPrompt(
          settings.sourceLang.toUpperCase(),
          settings.targetLang.toUpperCase(),
        ),
      ]
        .filter(Boolean)
        .join('\n');

      ws.send(
        JSON.stringify({
          setup: {
            model: this.model,
            generationConfig: {
              responseModalities: ['TEXT'],
              temperature: 0.2,
            },
            systemInstruction: {
              parts: [{ text: instruction }],
            },
          },
        }),
      );
    };

    ws.onmessage = (event) => {
      if (this.disconnected || this.socket !== ws) {
        return;
      }
      void this.handleServerMessage(event.data);
    };

    ws.onerror = () => {
      if (this.disconnected) {
        return;
      }
      callbacks.onStatus(
        'error',
        undefined,
        'Gemini Live WebSocket error. Check your API key or quota.',
      );
    };

    ws.onclose = () => {
      this.ready = false;
      if (!this.disconnected) {
        callbacks.onStatus('error', undefined, 'Gemini Live WebSocket disconnected.');
      }
    };
  }

  sendStreamFrame(frame: StreamingPcmFrame): void {
    if (!this.ready || !this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return;
    }

    const utteranceCheck = this.utteranceTracker.feed(frame.timestamp, frame.rms >= 0.004);
    if (this.turnStartedAt === 0) {
      this.turnStartedAt = frame.timestamp;
    }

    const pcmBytes = new ArrayBuffer(frame.samples.byteLength);
    new Uint8Array(pcmBytes).set(
      new Uint8Array(
        frame.samples.buffer,
        frame.samples.byteOffset,
        frame.samples.byteLength,
      ),
    );

    this.socket.send(
      JSON.stringify({
        realtimeInput: {
          mediaChunks: [
            {
              mimeType: `audio/pcm;rate=${frame.sampleRate}`,
              data: arrayBufferToBase64(pcmBytes),
            },
          ],
        },
      }),
    );

    if (utteranceCheck.shouldForceFinalize && this.turnBuffer.trim()) {
      this.emitTurnText(utteranceCheck.utteranceId, this.turnBuffer, true);
      this.turnBuffer = '';
      this.turnStartedAt = 0;
    }
  }

  sendKeepAlive(): void {
    if (!this.ready || !this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return;
    }
    // Send a minimal silent PCM keep-alive chunk to keep the WebSocket warm.
    const bytes = new ArrayBuffer(320);
    this.socket.send(
      JSON.stringify({
        realtimeInput: {
          mediaChunks: [
            {
              mimeType: 'audio/pcm;rate=16000',
              data: arrayBufferToBase64(bytes),
            },
          ],
        },
      }),
    );
  }

  async sendAudioChunk(chunk: AudioChunk): Promise<void> {
    this.sendStreamFrame({
      samples: chunk.samples,
      sampleRate: chunk.sampleRate,
      rms: 0.02,
      timestamp: chunk.timestamp,
    });
  }

  async flush(): Promise<void> {
    if (this.turnBuffer.trim()) {
      const id = this.utteranceTracker.ensureUtterance(Date.now());
      this.emitTurnText(id, this.turnBuffer, true);
      this.turnBuffer = '';
      this.utteranceTracker.completeUtterance();
    }
  }

  updateSettings(settings: UserSettings): void {
    this.settings = settings;
  }

  async disconnect(): Promise<void> {
    this.disconnected = true;
    this.ready = false;
    this.turnBuffer = '';
    this.turnStartedAt = 0;
    if (this.socket) {
      try {
        this.socket.close();
      } catch {
        // Ignore close errors.
      }
      this.socket = null;
    }
    this.contextBuffer.clear();
    this.sequenceGuard.reset();
    this.utteranceTracker.reset();
  }

  private async handleServerMessage(rawData: unknown): Promise<void> {
    let textPayload = '';
    if (typeof rawData === 'string') {
      textPayload = rawData;
    } else if (rawData instanceof Blob) {
      textPayload = await rawData.text();
    } else {
      return;
    }

    let message: BidiServerMessage;
    try {
      message = JSON.parse(textPayload) as BidiServerMessage;
    } catch {
      return;
    }

    if (message.setupComplete && !this.ready) {
      this.ready = true;
      this.callbacks?.onStatus('capturing', `Connected to Gemini Live (${this.model}).`);
      return;
    }

    const content = message.serverContent;
    if (!content) {
      return;
    }

    const parts = content.modelTurn?.parts ?? [];
    for (const part of parts) {
      if (typeof part.text === 'string') {
        this.turnBuffer += part.text;
      }
    }

    if (this.turnBuffer.trim()) {
      const utteranceId = this.utteranceTracker.ensureUtterance(Date.now());
      if (content.turnComplete) {
        this.emitTurnText(utteranceId, this.turnBuffer, true);
        this.turnBuffer = '';
        this.turnStartedAt = 0;
        this.utteranceTracker.completeUtterance();
      } else {
        this.emitTurnText(utteranceId, this.turnBuffer, false);
      }
    }
  }

  private emitTurnText(
    utteranceId: string,
    rawText: string,
    isFinal: boolean,
  ): void {
    const callbacks = this.callbacks;
    if (!callbacks || !this.settings) {
      return;
    }

    const cleaned = rawText
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '')
      .trim();
    const startBrace = cleaned.indexOf('{');
    const endBrace = cleaned.lastIndexOf('}');
    if (startBrace < 0 || endBrace <= startBrace) {
      return;
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(cleaned.slice(startBrace, endBrace + 1)) as Record<string, unknown>;
    } catch {
      return;
    }

    const sourceText =
      typeof parsed.sourceText === 'string' ? parsed.sourceText.trim() : '';
    const translatedText =
      typeof parsed.translatedText === 'string' ? parsed.translatedText.trim() : '';
    if (!sourceText && !translatedText) {
      return;
    }

    const sequenceId = this.sequenceGuard.nextSequenceId();
    if (!this.sequenceGuard.accept(sequenceId)) {
      return;
    }

    const now = Date.now();
    const latencyMs =
      this.turnStartedAt > 0 ? Math.max(0, now - this.turnStartedAt) : undefined;

    const payload: SubtitlePayload = {
      id: utteranceId,
      utteranceId,
      sequenceId,
      latencyMs,
      sourceText,
      translatedText,
      timestamp: this.turnStartedAt || now,
      isFinal,
    };

    if (isFinal) {
      this.contextBuffer.push({ sourceText, translatedText });
      callbacks.onFinal(payload);
    } else {
      callbacks.onInterim(payload);
    }
  }
}
