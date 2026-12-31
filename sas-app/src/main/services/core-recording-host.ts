/**
 * Project-scoped recording reads, and (S-866 A1+A2) the recorder's take on the core: a store take
 * (`audio.startRecording{store:true}`, core-recording-store.ts), its chunk boundaries and its stop. The chunks become
 * clips through `writeAudioClip` (core-sample-tracks.ts), which attaches a store chunk through `recStore.attach`.
 */
import { captureDenied } from './consent-ledger';
import { PluginError, type AudioInputDevice, type RecordingInputReady, type RecordingTargetInfo } from '../../shared/types/plugin-sdk.types';
import type { CoreHostCall, CoreHostHandler } from './core-host-methods';
import { activeCoreDocument } from './core-document-runtime';
import { findCoreScene } from './core-document';
import { getCurrentCoreProject } from './core-project-state';
import { isTransitionRenderInProgress } from './transition-render-lock';
import { recordingReader, recordingReadError, readInputDevices, readCurrentInput, readInputLevel, type RecordingReader } from './core-recording-reads';
import { reserveStoreStart, startStoreTake, stopTakeForPanel, waitedForSong } from './core-recording-store';
import { getSharedEngine } from '../../audio-engine/engine-client';
import { giveBackInput, look, openInputForTake } from '../../audio-engine/input-use';

async function readerFor(call: CoreHostCall, capture = false): Promise<RecordingReader> {
  if (getCurrentCoreProject()?.id !== call.projectRef) throw new PluginError('NO_PROJECT', 'The recording read belongs to another project.');
  if (capture) {
    if (!call.assertAudioCapture) throw new PluginError('CAPABILITY_DENIED', 'audioCapture capability check is required.');
    call.assertAudioCapture();
  }
  return recordingReader();
}

const getAudioInputDevices: CoreHostHandler = async (call): Promise<AudioInputDevice[]> => {
  return (await readInputDevices(await readerFor(call, true))).devices;
};
const getCurrentInputDevice: CoreHostHandler = async (call): Promise<AudioInputDevice | null> => {
  const reader = await readerFor(call);
  const current = await readCurrentInput(reader);
  if (!current.deviceId) return null;
  const listed = await readInputDevices(reader);
  const device = listed.devices.find(d => d.deviceId === current.deviceId);
  if (!device) throw recordingReadError('DEVICE_NOT_FOUND', 'The configured input is not in the current device list.');
  return device;
};
const getRecordingLatencyOffsetSamples: CoreHostHandler = async (call): Promise<number> => {
  const reader = await readerFor(call);
  return (await reader.read(e => e.getRecordingLatencyOffsetSamples(), d => Number.isInteger(d.samples))).samples;
};
/** S-866 A1: the input meter (the recorder's level display), behind the same audioCapture check as the take. */
const getRecordingInputLevel: CoreHostHandler = async (call) => {
  return look(async () => readInputLevel(await readerFor(call, true)));
};
const getRecordingTargetInfo: CoreHostHandler = async (call): Promise<RecordingTargetInfo> => {
  const reader = await readerFor(call, true);
  const input = await readCurrentInput(reader);
  const output = await reader.read(e => e.getCurrentAudioDevice(), d => d.id === null || typeof d.id === 'string');
  const compatibility = await reader.read(e => e.canRecordWithRouting(input.deviceId ?? '', output.id ?? ''), d => typeof d.canRecord === 'boolean' && typeof d.reason === 'string');
  const rate = await reader.read(e => e.getEngineSampleRate(), d => Number.isFinite(d.sampleRate) && d.sampleRate >= 0);
  reader.check();
  const doc = activeCoreDocument()?.doc;
  if (!doc) throw new PluginError('NO_PROJECT', 'The core project document is not loaded.');
  const scene = call.activeSceneId ? findCoreScene(doc.project, call.activeSceneId)?.scene : null;
  if (call.activeSceneId && !scene) throw new PluginError('NO_PROJECT', 'The recording target scene is no longer available.');
  const meter = scene?.meter ?? doc.project.meter;
  return {
    engineSampleRate: rate.sampleRate,
    sceneId: scene?.id ?? null,
    isRenderLocked: isTransitionRenderInProgress(),
    bpm: doc.project.tempo,
    bars: scene?.lengthBars ?? null,
    timeSignature: `${meter.num}/${meter.den}`,
    canRecordSamplePerfect: compatibility.canRecord,
    recordingCompatibilityReason: compatibility.reason,
  };
};
/** The recording refusal the legacy host throws, with the engine's typed reason kept (`noSpace`, `storeFull`, ...). */
function refused(code: 'AUDIO_CAPTURE_DENIED' | 'ENGINE_ERROR', what: string, r: { error?: string; errorCode?: string; retryable?: boolean; details?: unknown }): PluginError {
  const details = r.details !== null && typeof r.details === 'object' ? (r.details as Record<string, unknown>) : {};
  return new PluginError(code, r.error ?? what, {
    ...(r.errorCode ? { reason: r.errorCode } : {}),
    ...(typeof details.why === 'string' ? { why: details.why } : {}),
    ...(r.retryable !== undefined ? { retryable: r.retryable } : {}),
  });
}

/** The input opens before the scene starts. What stands against it is an answer: the panel shows it and plays nothing. */
const prepareTrackRecording: CoreHostHandler = async (call, [deviceId]): Promise<RecordingInputReady> => {
  const noInput = captureDenied();
  if (noInput !== null) return { active: false, reason: noInput };
  const reader = await readerFor(call, true);
  if (deviceId !== undefined && deviceId !== null && typeof deviceId !== 'string') {
    throw new PluginError('VALIDATION_ERROR', 'prepareTrackRecording: deviceId must be a string', { reason: 'INVALID_PARAMS' });
  }
  return openInputForTake(typeof deviceId === 'string' ? deviceId : '', async () => (await readInputLevel(reader)).active);
};

/** The recorder's take, into the core's recording store (the legacy host's checks, then `store:true`). */
const startTrackRecording: CoreHostHandler = async (call, [deviceId]) => {
  const noInput = captureDenied();
  if (noInput !== null) throw new PluginError('AUDIO_CAPTURE_DENIED', noInput, { reason: 'consent_denied', retryable: false });
  const admission = reserveStoreStart(call.projectRef);
  const denied = () => new PluginError('ENGINE_ERROR', 'Recording start unavailable or superseded.');
  if (!admission) throw denied();
  try {
    await readerFor(call, true);
    if (call.assertSceneMeter) await call.assertSceneMeter(call.activeSceneId);
    const { isTransitionRenderInProgress, yieldBackgroundRender, describeActiveRender, getActiveRenderKind } = await import('./transition-render-lock');
    await yieldBackgroundRender();
    if (isTransitionRenderInProgress()) {
      throw new PluginError('ENGINE_ERROR', `${describeActiveRender(getActiveRenderKind())} — recording can start once it finishes`);
    }
    if (deviceId !== undefined && deviceId !== null && typeof deviceId !== 'string') {
      throw new PluginError('VALIDATION_ERROR', 'startTrackRecording: deviceId must be a string', { reason: 'INVALID_PARAMS' });
    }
    if (!admission.current()) throw denied();
    const engine = await getSharedEngine();
    // The recorder opens at the engine's rate (no downstream resample: the legacy host's Path 2).
    let sampleRate = 48000;
    if (!admission.current()) throw denied();
    const sr = await engine.getEngineSampleRate();
    if (sr.ok && sr.data && sr.data.sampleRate > 0) sampleRate = sr.data.sampleRate;
    if (!admission.current()) throw denied();
    const r = await startStoreTake(call.projectRef, typeof deviceId === 'string' ? deviceId : '', { channels: 1, bitDepth: 16, sampleRate }, admission, call.pluginId);
    if (!r.ok) throw refused('AUDIO_CAPTURE_DENIED', 'Engine refused startRecording', r);
  } catch (err) {
    giveBackInput();
    throw err;
  } finally {
    admission.release();
  }
};

const markRecordingChunkBoundary: CoreHostHandler = async (call, [boundaryHostTimeNs]) => {
  if (!call.assertAudioCapture) throw new PluginError('CAPABILITY_DENIED', 'audioCapture capability check is required.');
  call.assertAudioCapture();
  if (boundaryHostTimeNs !== undefined && (typeof boundaryHostTimeNs !== 'number' || !Number.isFinite(boundaryHostTimeNs))) {
    throw new PluginError('VALIDATION_ERROR', 'markRecordingChunkBoundary: boundaryHostTimeNs must be a number', { reason: 'INVALID_PARAMS' });
  }
  const engine = await getSharedEngine();
  const r = await engine.markRecordingChunkBoundary(typeof boundaryHostTimeNs === 'number' ? boundaryHostTimeNs : undefined);
  if (!r.ok) throw refused('ENGINE_ERROR', 'Engine refused markRecordingChunkBoundary', r);
};

/** Stops the take on whatever project is open: a take never outlives its stop because the project changed. */
const stopTrackRecording: CoreHostHandler = async (call) => {
  if (!call.assertAudioCapture) throw new PluginError('CAPABILITY_DENIED', 'audioCapture capability check is required.');
  call.assertAudioCapture();
  // Prepared, and its scene did not start: there is no take to stop, only an input to give back.
  if (giveBackInput()) return { finalChunkPath: '', durationMs: 0 };
  if (await waitedForSong()) return { finalChunkPath: '', durationMs: 0 }; // nothing is left to stop
  const r = await stopTakeForPanel(call.pluginId);
  if (!r.ok || !r.data) throw refused('ENGINE_ERROR', 'Engine refused stopRecording', r);
  return { finalChunkPath: r.data.finalChunkPath, durationMs: r.data.durationMs };
};

export const CORE_RECORDING_HOST_HANDLERS: Readonly<Record<string, CoreHostHandler>> = {
  getAudioInputDevices, getCurrentInputDevice, getRecordingLatencyOffsetSamples, getRecordingTargetInfo,
};

/** S-866 A1+A2: served only under the lab switch (store-recording-lab.ts STORE_RECORDING_HOST_METHODS). */
export const CORE_STORE_RECORDING_HOST_HANDLERS: Readonly<Record<string, CoreHostHandler>> = {
  getRecordingInputLevel, prepareTrackRecording, startTrackRecording, markRecordingChunkBoundary, stopTrackRecording,
};
