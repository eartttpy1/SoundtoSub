import {
  DEFAULT_PCM_FRAME_SIZE,
  PCM_CHUNK_DURATION_MS,
  PCM_PROCESSOR_NAME,
  TARGET_SAMPLE_RATE,
  isPcmChunkMessage,
} from '../audio/constants';
import {
  SilenceKeepAliveGate,
  VoiceActivityDetector,
  type VadOptions,
  type VadSegment,
} from '../audio/vad';
import {
  createTranslationProvider,
  requiresProviderReconnect,
} from '../services/providerFactory';
import type { ProviderCallbacks, TranslationAudioProvider } from '../services/types';
import {
  SUBTITLE_STREAM_PORT_NAME,
  SYNC_PROFILE_CONFIG,
  isExtensionMessage,
  type CaptureStatus,
  type ExtensionMessage,
  type SubtitlePayload,
  type SubtitleStreamChunkMessage,
  type SyncProfile,
  type UserSettings,
} from '../types/messages';

interface ChromeTabAudioMandatoryConstraints {
  chromeMediaSource: 'tab';
  chromeMediaSourceId: string;
}

interface ChromeTabMediaStreamConstraints {
  audio: {
    mandatory: ChromeTabAudioMandatoryConstraints;
  };
  video: false;
}

const MAX_LOOKAHEAD_DELAY_SECONDS = 10;

interface CapturePipelineState {
  tabId: number;
  settings: UserSettings;
  mediaStream: MediaStream;
  audioContext: AudioContext;
  sourceNode: MediaStreamAudioSourceNode;
  playbackDelayNode: DelayNode;
  workletNode: AudioWorkletNode | null;
  silentGainNode: GainNode | null;
  vad: VoiceActivityDetector;
  silenceGate: SilenceKeepAliveGate;
  provider: TranslationAudioProvider;
  sessionId: number;
  frameCount: number;
  peakRms: number;
  lastDiagnosticAt: number;
  hasEmittedSegment: boolean;
}

function clampDelaySeconds(delayMs: number | undefined): number {
  if (typeof delayMs !== 'number' || !Number.isFinite(delayMs) || delayMs <= 0) {
    return 0;
  }
  return Math.min(MAX_LOOKAHEAD_DELAY_SECONDS, delayMs / 1000);
}

let pipeline: CapturePipelineState | null = null;
let sessionCounter = 0;
let emitSequenceCounter = 0;
let streamPort: chrome.runtime.Port | null = null;

function ensureStreamPort(): chrome.runtime.Port | null {
  if (streamPort) {
    return streamPort;
  }
  try {
    const port = chrome.runtime.connect({ name: SUBTITLE_STREAM_PORT_NAME });
    streamPort = port;
    port.onDisconnect.addListener(() => {
      if (streamPort === port) {
        streamPort = null;
      }
    });
    return port;
  } catch {
    return null;
  }
}

function sendStreamMessage(message: ExtensionMessage): void {
  const port = ensureStreamPort();
  if (port) {
    try {
      port.postMessage(message);
      return;
    } catch {
      streamPort = null;
    }
  }
  safeSendRuntime(message);
}

function vadOptionsForProfile(
  syncProfile: SyncProfile,
  supportsStreaming: boolean,
): VadOptions {
  const cfg = SYNC_PROFILE_CONFIG[syncProfile] ?? SYNC_PROFILE_CONFIG.balanced;
  if (supportsStreaming) {
    return {
      sampleRate: TARGET_SAMPLE_RATE,
      silenceFrames: Math.max(2, Math.round(cfg.endpointingMs / PCM_CHUNK_DURATION_MS)),
      maxUtteranceMs: cfg.maxUtteranceMs,
      interimIntervalMs: cfg.interimThrottleMs,
      minSpeechFrames: 2,
    };
  }

  // REST generateContent providers (e.g. Gemini Free Tier ~15 RPM) must disable
  // sub-second interim polling to avoid instant HTTP 429 quota exhaustion.
  const restMaxUtteranceMs =
    syncProfile === 'ultra-fast'
      ? 5000
      : syncProfile === 'accurate'
        ? 8000
        : 6500;

  return {
    sampleRate: TARGET_SAMPLE_RATE,
    silenceFrames: Math.max(4, Math.round(cfg.endpointingMs / PCM_CHUNK_DURATION_MS)),
    maxUtteranceMs: restMaxUtteranceMs,
    interimIntervalMs: 0,
    minSpeechFrames: 4,
  };
}

function safeSendRuntime(message: ExtensionMessage): void {
  try {
    void chrome.runtime.sendMessage(message).catch(() => undefined);
  } catch {
    // Ignore when extension runtime listeners are unavailable.
  }
}

function emitStatus(
  status: CaptureStatus,
  tabId: number | undefined,
  message?: string,
  error?: string,
): void {
  safeSendRuntime({
    type: 'STATUS_UPDATE',
    status,
    tabId,
    message,
    error,
  });
}

function emitStreamChunk(chunk: SubtitleStreamChunkMessage): void {
  sendStreamMessage(chunk);
}

function emitInterim(payload: SubtitlePayload): void {
  const sequenceId = payload.sequenceId ?? ++emitSequenceCounter;
  const utteranceId = payload.utteranceId ?? payload.id;
  sendStreamMessage({
    type: 'SUBTITLE_INTERIM',
    sequenceId,
    utteranceId,
    isFinal: false,
    latencyMs: payload.latencyMs,
    payload: {
      ...payload,
      sequenceId,
      utteranceId,
      isFinal: false,
    },
  });
}

function emitFinal(payload: SubtitlePayload): void {
  const sequenceId = payload.sequenceId ?? ++emitSequenceCounter;
  const utteranceId = payload.utteranceId ?? payload.id;
  sendStreamMessage({
    type: 'SUBTITLE_FINAL',
    sequenceId,
    utteranceId,
    isFinal: true,
    latencyMs: payload.latencyMs,
    payload: {
      ...payload,
      sequenceId,
      utteranceId,
      isFinal: true,
    },
  });
}

function createProviderCallbacks(
  sessionId: number,
  tabId: number,
): ProviderCallbacks {
  return {
    onInterim: (payload) => {
      if (pipeline?.sessionId === sessionId) {
        emitInterim(payload);
      }
    },
    onFinal: (payload) => {
      if (pipeline?.sessionId === sessionId) {
        emitFinal(payload);
      }
    },
    onStreamChunk: (chunk) => {
      if (pipeline?.sessionId === sessionId) {
        emitStreamChunk(chunk);
      }
    },
    onStatus: (status, message, error) => {
      if (pipeline?.sessionId === sessionId) {
        emitStatus(status, tabId, message, error);
      }
    },
  };
}

function dispatchSegment(state: CapturePipelineState, segment: VadSegment): void {
  const isFirst = !state.hasEmittedSegment;
  state.hasEmittedSegment = true;
  if (isFirst) {
    emitStatus(
      'capturing',
      state.tabId,
      `Detected speech (${(segment.durationMs / 1000).toFixed(1)}s) — sending to ${state.settings.provider}...`,
    );
  }
  void state.provider.sendAudioChunk({
    samples: segment.samples,
    sampleRate: segment.sampleRate,
    isFinal: segment.isFinal,
    durationMs: segment.durationMs,
    timestamp: segment.startedAt,
  });
}

async function captureTabAudioStream(streamId: string): Promise<MediaStream> {
  const constraints: ChromeTabMediaStreamConstraints = {
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId,
      },
    },
    video: false,
  };

  return navigator.mediaDevices.getUserMedia(
    constraints as unknown as MediaStreamConstraints,
  );
}

async function teardownPipeline(): Promise<void> {
  const active = pipeline;
  pipeline = null;
  if (!active) {
    return;
  }

  try {
    const trailing = active.vad.flush();
    if (trailing) {
      await active.provider
        .sendAudioChunk({
          samples: trailing.samples,
          sampleRate: trailing.sampleRate,
          isFinal: true,
          durationMs: trailing.durationMs,
          timestamp: trailing.startedAt,
        })
        .catch(() => undefined);
    }
    await active.provider.flush().catch(() => undefined);
  } finally {
    if (active.workletNode) {
      active.workletNode.port.onmessage = null;
      active.workletNode.disconnect();
    }
    if (active.silentGainNode) {
      active.silentGainNode.disconnect();
    }
    active.playbackDelayNode.disconnect();
    active.sourceNode.disconnect();

    for (const track of active.mediaStream.getTracks()) {
      track.stop();
    }

    await active.provider.disconnect().catch(() => undefined);
    active.vad.reset();
    active.silenceGate.reset();

    if (active.audioContext.state !== 'closed') {
      await active.audioContext.close().catch(() => undefined);
    }
  }
}

async function initAudioPipeline(
  streamId: string,
  tabId: number,
  settings: UserSettings,
): Promise<void> {
  await teardownPipeline();

  const sessionId = ++sessionCounter;
  const mediaStream = await captureTabAudioStream(streamId);

  const audioContext = new AudioContext();
  if (audioContext.state === 'suspended') {
    await audioContext.resume();
  }

  const sourceNode = audioContext.createMediaStreamSource(mediaStream);

  // CRITICAL: Route tab audio back to speakers so the tab is NOT muted.
  // Insert a DelayNode so Lookahead Delay Mode delays speaker playback while
  // the AI AudioWorklet path below stays at 0 ms (hearing dialogue ahead of you).
  const playbackDelayNode = audioContext.createDelay(MAX_LOOKAHEAD_DELAY_SECONDS);
  const initialDelaySec = clampDelaySeconds(settings.lookaheadDelayMs);
  playbackDelayNode.delayTime.setValueAtTime(initialDelaySec, audioContext.currentTime);
  sourceNode.connect(playbackDelayNode);
  playbackDelayNode.connect(audioContext.destination);

  const provider = createTranslationProvider(settings);
  const vad = new VoiceActivityDetector(
    vadOptionsForProfile(settings.syncProfile, Boolean(provider.sendStreamFrame)),
  );
  const silenceGate = new SilenceKeepAliveGate();

  const state: CapturePipelineState = {
    tabId,
    settings,
    mediaStream,
    audioContext,
    sourceNode,
    playbackDelayNode,
    workletNode: null,
    silentGainNode: null,
    vad,
    silenceGate,
    provider,
    sessionId,
    frameCount: 0,
    peakRms: 0,
    lastDiagnosticAt: Date.now(),
    hasEmittedSegment: false,
  };
  pipeline = state;

  for (const track of mediaStream.getTracks()) {
    track.addEventListener(
      'ended',
      () => {
        if (pipeline?.sessionId === sessionId) {
          void teardownPipeline().finally(() => {
            emitStatus('idle', tabId, 'Tab audio capture ended.');
          });
        }
      },
      { once: true },
    );
  }

  try {
    // Load AudioWorklet module strictly from extension origin (CSP 'self' safe).
    const workletUrl = chrome.runtime.getURL('pcm-processor.js');
    await audioContext.audioWorklet.addModule(workletUrl);

    if (pipeline?.sessionId !== sessionId) {
      return;
    }

    const workletNode = new AudioWorkletNode(audioContext, PCM_PROCESSOR_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: {
        targetSampleRate: TARGET_SAMPLE_RATE,
        frameSize: DEFAULT_PCM_FRAME_SIZE,
      },
    });

    // Pull audio through the worklet graph via a muted gain node without doubling tab audio.
    const silentGainNode = audioContext.createGain();
    silentGainNode.gain.value = 0;

    sourceNode.connect(workletNode);
    workletNode.connect(silentGainNode);
    silentGainNode.connect(audioContext.destination);

    workletNode.port.onmessage = (event: MessageEvent<unknown>) => {
      if (pipeline?.sessionId !== sessionId) {
        return;
      }
      if (!isPcmChunkMessage(event.data)) {
        return;
      }
      state.frameCount += 1;
      if (event.data.rms > state.peakRms) {
        state.peakRms = event.data.rms;
      }
      const now = Date.now();
      if (!state.hasEmittedSegment && now - state.lastDiagnosticAt >= 2000) {
        state.lastDiagnosticAt = now;
        const levelHint =
          state.peakRms < 0.001
            ? 'no audio detected (check tab mute/volume)'
            : `peak RMS ${state.peakRms.toFixed(4)}`;
        emitStatus('capturing', tabId, `Listening… ${levelHint}`);
        state.peakRms = 0;
      }

      const chunkDurationMs =
        (event.data.samples.length / event.data.sampleRate) * 1000;
      const gateDecision = state.silenceGate.process(event.data.rms, chunkDurationMs);

      // Persistent WebSocket path: stream 100 ms PCM directly; send keep-alive after >2 s silence.
      if (state.provider.sendStreamFrame) {
        if (gateDecision.shouldForwardAudio) {
          state.provider.sendStreamFrame({
            samples: event.data.samples,
            sampleRate: event.data.sampleRate,
            rms: event.data.rms,
            timestamp: now,
          });
        } else if (gateDecision.shouldSendKeepAlive) {
          state.provider.sendKeepAlive?.();
        }
        return;
      }

      const segment = state.vad.processFrame(event.data.samples, event.data.rms);
      if (segment) {
        dispatchSegment(state, segment);
      }
    };

    state.workletNode = workletNode;
    state.silentGainNode = silentGainNode;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await teardownPipeline();
    emitStatus('error', tabId, undefined, `Failed to initialize AudioWorklet: ${message}`);
    return;
  }

  await provider.connect(settings, createProviderCallbacks(sessionId, tabId));
}

async function handleSettingsUpdated(nextSettings: UserSettings): Promise<void> {
  const active = pipeline;
  if (!active) {
    return;
  }

  const prevSettings = active.settings;
  active.settings = nextSettings;
  const nextDelaySec = clampDelaySeconds(nextSettings.lookaheadDelayMs);
  active.playbackDelayNode.delayTime.setValueAtTime(
    nextDelaySec,
    active.audioContext.currentTime,
  );
  active.vad.updateOptions(
    vadOptionsForProfile(nextSettings.syncProfile, Boolean(active.provider.sendStreamFrame)),
  );

  if (!requiresProviderReconnect(prevSettings, nextSettings)) {
    active.provider.updateSettings(nextSettings);
    return;
  }

  const previousProvider = active.provider;
  const nextProvider = createTranslationProvider(nextSettings);
  active.provider = nextProvider;
  active.vad.updateOptions(
    vadOptionsForProfile(nextSettings.syncProfile, Boolean(nextProvider.sendStreamFrame)),
  );
  active.vad.reset();

  await previousProvider.disconnect().catch(() => undefined);

  if (pipeline?.sessionId !== active.sessionId) {
    await nextProvider.disconnect().catch(() => undefined);
    return;
  }

  await nextProvider.connect(
    nextSettings,
    createProviderCallbacks(active.sessionId, active.tabId),
  );
}

chrome.runtime.onMessage.addListener((rawMessage: unknown) => {
  if (!isExtensionMessage(rawMessage)) {
    return false;
  }

  switch (rawMessage.type) {
    case 'INIT_AUDIO': {
      void initAudioPipeline(
        rawMessage.streamId,
        rawMessage.tabId,
        rawMessage.settings,
      ).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        emitStatus('error', rawMessage.tabId, undefined, `Audio capture failed: ${message}`);
        void teardownPipeline();
      });
      return false;
    }

    case 'SETTINGS_UPDATED': {
      void handleSettingsUpdated(rawMessage.settings).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        emitStatus('error', pipeline?.tabId, undefined, `Failed to apply settings: ${message}`);
      });
      return false;
    }

    case 'STOP_CAPTURE': {
      void teardownPipeline();
      return false;
    }

    default:
      return false;
  }
});

window.addEventListener('pagehide', () => {
  void teardownPipeline();
});

window.addEventListener('beforeunload', () => {
  void teardownPipeline();
});
