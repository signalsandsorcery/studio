/** The recording calls of a panel and of the page's input settings, answered by the browser's recorder in Desktop's shapes. */
import type { RecordingTargetInfo } from '../../shared/types/plugin-sdk.types';
import type { BrowserRecorder } from './browserRecorder';
import { unsupportedOnWeb } from './unsupportedOnWeb';

export interface RecordingScene {
  sceneId: string | null;
  bpm: number;
  bars: number | null;
  timeSignature: string;
  sampleRate: number;
}

const METHODS = new Set([
  'getAudioInputDevices', 'getCurrentInputDevice', 'getRecordingTargetInfo', 'prepareTrackRecording', 'startTrackRecording', 'markRecordingChunkBoundary',
  'stopTrackRecording', 'getRecordingInputLevel', 'clearRecordingInputClipIndicator', 'getRecordingLatencyOffsetSamples',
]);

const failed = (error: unknown): { success: false; error: string } =>
  ({ success: false, error: error instanceof Error ? error.message : String(error) });
const done = async (run: () => unknown): Promise<{ success: boolean; error?: string }> => {
  try {
    await run();
    return { success: true };
  } catch (error) {
    return failed(error);
  }
};

export class BrowserRecordingCalls {
  constructor(private readonly recorder: BrowserRecorder, private readonly scene: () => RecordingScene) {}

  handles(method: string): boolean { return METHODS.has(method); }

  async invoke(pluginId: string, method: string, args: readonly unknown[]): Promise<unknown> {
    const { recorder } = this;
    switch (method) {
      case 'getAudioInputDevices': return recorder.inputs();
      case 'getCurrentInputDevice': return recorder.currentInput();
      case 'getRecordingTargetInfo': return this.target();
      case 'prepareTrackRecording': return recorder.prepare(typeof args[0] === 'string' ? args[0] : undefined);
      case 'startTrackRecording': return recorder.start(pluginId, typeof args[0] === 'string' ? args[0] : undefined);
      case 'markRecordingChunkBoundary': return recorder.boundary(typeof args[0] === 'number' ? args[0] : undefined);
      case 'stopTrackRecording': return recorder.stop();
      case 'getRecordingInputLevel': return recorder.level();
      case 'clearRecordingInputClipIndicator': return recorder.clearClip();
      default: return recorder.latencySamples();
    }
  }

  private target(): RecordingTargetInfo {
    const { sampleRate, ...scene } = this.scene();
    // One clock runs the microphone and the speakers here: the browser brings the microphone to the context's rate.
    const chosen = this.recorder.chosenInput() !== null;
    return {
      ...scene, engineSampleRate: sampleRate, isRenderLocked: false, canRecordSamplePerfect: chosen,
      ...(chosen ? {} : { recordingCompatibilityReason: 'input_device_not_configured' }),
    };
  }

  /** `audioDevice` of the page: the input half. */
  readonly inputSettings = {
    listInputs: async (): Promise<{ devices: Awaited<ReturnType<BrowserRecorder['inputs']>>; error?: string }> => {
      try {
        return { devices: await this.recorder.inputs() };
      } catch (error) {
        return { devices: [], error: failed(error).error };
      }
    },
    getCurrentInput: async (): Promise<{ deviceId: string | null; label: string | null; error?: string }> => {
      try {
        const device = await this.recorder.currentInput();
        return { deviceId: device?.deviceId ?? null, label: device?.label ?? null };
      } catch (error) {
        return { deviceId: this.recorder.chosenInput(), label: null, error: failed(error).error };
      }
    },
    setInput: (deviceId: string) => done(() => this.recorder.chooseInput(deviceId)),
    onInputDeviceChanged: (listener: (deviceId: string) => void) => this.recorder.onInputChanged(listener),
    getInputLevel: async () => this.recorder.level(),
    clearInputClipIndicator: () => done(() => this.recorder.clearClip()),
    getRecordingLatencyOffset: async () => ({ samples: this.recorder.latencySamples() }),
    setRecordingLatencyOffset: (samples: number) => done(() => this.recorder.setLatencySamples(samples)),
    // The microphone opens when a meter asks for its level, never because the page loaded.
    startInputMonitoring: unsupportedOnWeb('Keeping the microphone open'),
    stopInputMonitoring: () => done(() => this.recorder.release()),
  };
}
