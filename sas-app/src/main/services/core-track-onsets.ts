/**
 * J8 (S-871; Steve, D-684: port everything left to the core): `readTrackOnsets` (SDK 3.24.0, S-411) on a project of the engine core.
 *
 * The legacy derivation (track-onsets/read-track-onsets.ts) reads the track from the music DB and bounces it with the
 * legacy engine. On core the reading is the SAME measurement over the core's own bounce:
 *   - the track is the DOCUMENT's (any panel's: read-only, never ownership-gated, as on the legacy engine); an unknown id is
 *     null, as is a track with nothing a bounce could sound (no audio clip, no loop, no freeze, no MIDI note);
 *   - a small LRU keyed by the track's content in the document (its notes, chain, clips, fader, meta), the scene's span
 *     and meter and the project tempo: an unchanged track is never bounced again;
 *   - the user's playback is never stopped: playing → the retryable TRANSPORT_PLAYING refusal, nothing taken; a
 *     transition render running → TRANSITION_RENDER_IN_PROGRESS;
 *   - the bounce is core-scene-export.ts `coreBounceTrack` (the S-638 recipe exportTrackAudio uses: its own scene, only
 *     it, as heard, under the render lock), and the measurement `analyzeLoop` (the same detector, cyclic copy and
 *     strengths), then the SDK's `finishTrackOnsets`.
 * Nothing here reads or writes the music DB or a project row (D-452, D-488); the temp WAV the detector reads is the
 * legacy's slot (`<userData>/temp/track-onsets`), deleted after each read.
 */
import { createHash } from 'crypto';
import * as path from 'path';

import { finishTrackOnsets, resolveTrackOnsetsMaxCount, type RawTrackOnsets, type TrackOnsets } from '@signalsandsorcery/plugin-sdk/track-onsets';

import { PluginError } from '../../shared/types/plugin-sdk.types';
import type { OnsetResult } from './audio-feature-service';
import { activeCoreDocument, peekCoreDocumentStore } from './core-document-runtime';
import { findCoreTrack, type CoreScene, type CoreTrack } from './core-document';
import { getCurrentCoreProject } from './core-project-state';
import type { CoreHostingHandler } from './core-plugin-hosting';
import { analyzeLoop, bounceError, busyError, playbackActiveError, TrackOnsetsCache } from './track-onsets/read-track-onsets';
import { readWavMono, type MonoAudio } from './track-onsets/onset-audio';

/** The parts the derivation uses (tests replace them). */
export interface CoreOnsetDeps {
  bounce: (trackId: string) => Promise<{ renderedPath: string; bpm: number }>;
  readAudio: (wavPath: string) => Promise<MonoAudio>;
  detectOnsets?: (wavPath: string) => Promise<OnsetResult>;
  /** Is the transport playing (either deck, the arrangement)? */
  isPlaying: () => Promise<boolean>;
  /** The MIDI notes of a clip (null when unreadable: counted as sound). */
  noteCount: (clipId: string) => Promise<number | null>;
  tempDir: () => Promise<string>;
}

/** core-track-freeze.ts CORE_FREEZE_META_KEY / META_REGISTRY.track.sample (literal: no import of the freeze module). */
const FREEZE_KEY = 'app.freeze';
const SAMPLE_KEY = 'app.sample';

const DEFAULT_DEPS: CoreOnsetDeps = {
  bounce: async (trackId) => {
    const { coreBounceTrack } = await import('./core-scene-export');
    return coreBounceTrack(trackId);
  },
  readAudio: readWavMono,
  isPlaying: async () => {
    try {
      const { getSharedEngine } = await import('../../audio-engine/engine-client');
      const r = await (await getSharedEngine()).transportGetState();
      return r.ok && r.data ? r.data.isPlaying === true : false;
    } catch {
      return false;
    }
  },
  noteCount: async (clipId) => {
    const store = peekCoreDocumentStore();
    if (!store) return null;
    const r = await store.getClips([clipId]);
    return r.ok ? (r.data[0]?.notes ?? []).length : null;
  },
  tempDir: async () => {
    const { getConsistentUserDataPath } = await import('../../shared/paths');
    return path.join(getConsistentUserDataPath(), 'temp', 'track-onsets');
  },
};
let deps: CoreOnsetDeps = DEFAULT_DEPS;

const cache = new TrackOnsetsCache(64);

/** Test seam: replace parts (null restores the production ones; the cache is cleared either way). */
export function _setCoreOnsetDepsForTests(next: Partial<CoreOnsetDeps> | null): void {
  deps = next ? { ...DEFAULT_DEPS, ...next } : DEFAULT_DEPS;
  cache.clear();
}

/** One measurement at a time (two bounces would queue on the render lock anyway). */
let chain: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => undefined);
  return run;
}

async function hasSound(track: CoreTrack): Promise<boolean> {
  if (track.audioClips.length > 0) return true;
  if (track.meta[SAMPLE_KEY] !== undefined || track.meta[FREEZE_KEY] !== undefined) return true;
  const n = await deps.noteCount(track.clipId);
  return n === null || n > 0; // unreadable: not certain, so measure
}

/** What decides the reading: the track as the document holds it, plus the loop span, meter and tempo. */
function signatureOf(track: CoreTrack, scene: CoreScene, tempo: number, notes: number | null): string {
  const parts = {
    track: { chain: track.chain, audioClips: track.audioClips, levelDb: track.levelDb, pan: track.pan, muted: track.muted, meta: track.meta, data: track.data, volumeAutomation: track.volumeAutomation ?? [], clipId: track.clipId, notes },
    bars: scene.lengthBars,
    meter: `${scene.meter.num}/${scene.meter.den}`,
    tempo,
  };
  return createHash('md5').update(JSON.stringify(parts)).digest('hex');
}

/** The routed `readTrackOnsets(trackDbId, opts)`: see the module comment. */
const readTrackOnsets: CoreHostingHandler = async (call, [trackDbId, opts]): Promise<TrackOnsets | null> => {
  const maxCount = resolveTrackOnsetsMaxCount(opts as Parameters<typeof resolveTrackOnsetsMaxCount>[0]);
  if (maxCount === null) throw new PluginError('VALIDATION_ERROR', 'maxCount must be an integer from 1 to 4096');
  if (typeof trackDbId !== 'string' || trackDbId === '') return null;
  const doc = activeCoreDocument()?.doc;
  if (!doc) return null;
  const place = findCoreTrack(doc.project, trackDbId);
  if (!place) return null;
  const { track, scene } = place;
  if (!(await hasSound(track))) return null;

  const notes = await deps.noteCount(track.clipId);
  const key = `${getCurrentCoreProject()?.id ?? call.projectRef}|${track.id}`;
  const signature = signatureOf(track, scene, doc.project.tempo, notes);
  let raw: RawTrackOnsets | null = cache.get(key, signature);
  if (!raw) {
    raw = await serialized(async (): Promise<RawTrackOnsets> => {
      const again = cache.get(key, signature);
      if (again) return again;
      if (await deps.isPlaying()) throw playbackActiveError(); // nothing taken, nothing stopped
      const { isTransitionRenderInProgress, yieldBackgroundRender, describeActiveRender, getActiveRenderKind } = await import('./transition-render-lock');
      await yieldBackgroundRender();
      if (isTransitionRenderInProgress()) {
        throw busyError('TRANSITION_RENDER_IN_PROGRESS', `${describeActiveRender(getActiveRenderKind())} — the reading can start once it finishes`);
      }
      let bounce: { renderedPath: string; bpm: number };
      try {
        bounce = await deps.bounce(track.id);
      } catch (err: unknown) {
        if (err instanceof PluginError) throw err;
        throw bounceError(err);
      }
      if (getCurrentCoreProject()?.id !== call.projectRef) {
        throw new PluginError('NO_PROJECT', 'The project changed while readTrackOnsets waited', { reason: 'PROJECT_CHANGED_WHILE_WAITING', retryable: false });
      }
      let audio: MonoAudio;
      try {
        audio = await deps.readAudio(bounce.renderedPath);
      } catch (err: unknown) {
        throw new PluginError('ENGINE_ERROR', `readTrackOnsets: the bounce is unreadable: ${err instanceof Error ? err.message : String(err)}`);
      }
      const bpm = bounce.bpm;
      if (!(Number.isFinite(bpm) && bpm > 0)) throw new PluginError('ENGINE_ERROR', `readTrackOnsets: the bounce reported an invalid tempo (${String(bpm)})`);
      const qnPerBar = (4 * scene.meter.num) / scene.meter.den;
      const durationSec = scene.lengthBars > 0 ? (scene.lengthBars * qnPerBar * 60) / bpm : audio.samples.length / audio.sampleRate;
      const measured = await analyzeLoop({ tempDir: await deps.tempDir(), ...(deps.detectOnsets ? { detectOnsets: deps.detectOnsets } : {}) }, { trackDbId: track.id }, audio, durationSec, bpm);
      cache.set(key, signature, measured);
      return measured;
    });
  }
  try {
    return finishTrackOnsets(raw, { maxCount });
  } catch (err: unknown) {
    console.error(`[CoreOnsets:${call.pluginId}] finishTrackOnsets refused the host's numbers:`, err);
    throw new PluginError('ENGINE_ERROR', `readTrackOnsets: ${err instanceof Error ? err.message : String(err)}`);
  }
};

/** Spread into CORE_HOST_HANDLERS. */
export const CORE_TRACK_ONSET_HANDLERS: Readonly<Record<string, CoreHostingHandler>> = {
  readTrackOnsets,
};
