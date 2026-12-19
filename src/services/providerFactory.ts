import type { TranslationProvider, UserSettings } from '../types/messages';
import { GeminiProvider } from './geminiProvider';
import type { AudioChunk, ProviderCallbacks, TranslationAudioProvider } from './types';

class PlaceholderProvider implements TranslationAudioProvider {
  readonly name: TranslationProvider;
  private readonly message: string;

  constructor(name: TranslationProvider, message: string) {
    this.name = name;
    this.message = message;
  }

  async connect(_settings: UserSettings, callbacks: ProviderCallbacks): Promise<void> {
    callbacks.onStatus('error', undefined, this.message);
  }

  async sendAudioChunk(_chunk: AudioChunk): Promise<void> {
    // No-op until this provider adapter is implemented.
  }

  async flush(): Promise<void> {
    // No-op.
  }

  updateSettings(_settings: UserSettings): void {
    // No-op.
  }

  async disconnect(): Promise<void> {
    // No-op.
  }
}

export function requiresProviderReconnect(
  previous: UserSettings,
  next: UserSettings,
): boolean {
  return previous.provider !== next.provider || previous.apiKey !== next.apiKey;
}

export function createTranslationProvider(
  settings: UserSettings,
): TranslationAudioProvider {
  switch (settings.provider) {
    case 'gemini':
      return new GeminiProvider();

    case 'openai':
      return new PlaceholderProvider(
        'openai',
        'OpenAI provider is not implemented yet. Please select Gemini in Options.',
      );

    case 'groq':
      return new PlaceholderProvider(
        'groq',
        'Groq provider is not implemented yet. Please select Gemini in Options.',
      );

    case 'custom':
      return new PlaceholderProvider(
        'custom',
        'Custom provider is not configured yet. Please select Gemini in Options.',
      );

    default: {
      const _exhaustive: never = settings.provider;
      throw new Error(`Unsupported translation provider: ${String(_exhaustive)}`);
    }
  }
}
