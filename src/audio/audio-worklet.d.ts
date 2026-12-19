/**
 * Minimal ambient type declarations for Web Audio Worklet Global Scope.
 * Kept local to `src/audio/` so strict TypeScript checks pass without
 * polluting or conflicting with standard DOM lib types.
 */

interface AudioParamDescriptor {
  readonly name: string;
  readonly automationRate?: 'a-rate' | 'k-rate';
  readonly defaultValue?: number;
  readonly minValue?: number;
  readonly maxValue?: number;
}

interface AudioWorkletProcessorOptions {
  readonly numberOfInputs?: number;
  readonly numberOfOutputs?: number;
  readonly outputChannelCount?: number[];
  readonly parameterData?: Record<string, number>;
  readonly processorOptions?: unknown;
}

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: AudioWorkletProcessorOptions);
  process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>,
  ): boolean;
}

interface AudioWorkletProcessorConstructor {
  new (options?: AudioWorkletProcessorOptions): AudioWorkletProcessor;
  readonly parameterDescriptors?: readonly AudioParamDescriptor[];
}

declare function registerProcessor(
  name: string,
  processorCtor: AudioWorkletProcessorConstructor,
): void;

declare const sampleRate: number;
declare const currentFrame: number;
declare const currentTime: number;
