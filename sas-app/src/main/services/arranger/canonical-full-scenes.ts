/**
 * Canonical full-scene timeline & renderer for interactive Minstrel transitions and `.sasplay` export/publish.
 *
 * When a Desktop project carries a linear DAW arrangement (repeated scene instances, intro `fadeInBeats`, outro
 * `fadeOutBeats`, or `play.mask` layer overrides), slicing the linear arrangement produces half-muted intro/outro
 * fragments instead of full, loopable Minstrel scenes. This module detects linear arrangement shaping, builds a
 * 1-section-per-unique-scene canonical timeline at each scene's full `lengthBars`, and renders each scene directly
 * via `scene.renderOnly` (`normaliseByRMS: false, peakLimitEnabled: false, bitDepth: 32`) so ALL unmuted scene-level
 * layers play together at full strength while preserving inter-scene `levelDb` dynamics.
 */
import * as fs from 'fs';
import * as path from 'path';
import { solveKickMatch, type ArrangementDoc, type KickProfileScene } from '@signalsandsorcery/arranger-contract';
import { integratedLoudness, kWeightedPower } from '../../../shared/audio/loudness';
import { buildWav } from '../../../shared/audio/loop-wav';
import { isSinging } from '../../../shared/sasplay/scene-pairs';
import { dbToLinear } from '../../../shared/utils/db-linear';
import { isRetryableRenderRefusal } from '../../../audio-engine/render-sandbox-silenced';
import { waitForQuietPeriod } from '../../../audio-engine/plugin-quiet-period';
import { coreSceneCatalog } from '../core-arrangement-doc';
import { coreTransportEngine, type CoreArrangementTarget } from '../core-arrangement-transport';
import { coreScenes, type CoreScene } from '../core-document';
import { exportIncludeList } from '../core-scene-export';
import { TAIL_CAP_SECONDS } from './arrangement-export-plan';
import type { StempackTimelineInput } from './stempack-export';
import { CHUNK_FRAMES, WavReader } from './wav-stream';

export type SceneGainEntry =
  | number
  | { readonly gainDb?: number | null; readonly source?: string; readonly match?: { readonly basis?: string } | null }
  | null
  | undefined;
export type SceneGainsMap = Readonly<Record<string, SceneGainEntry>>;

/**
 * Extract a finite dB offset from an ArrangementDoc `sceneGains[sceneId]` entry.
 * Legacy converted projects (`kp-2`) may carry `source: 'kick-match'` entries with `match.basis === 'kick'`, which matched
 * scenes solely by their isolated kick drum (e.g. boosting a quiet-kick / loud-wub-bass scene +2.9 dB while cutting full
 * scenes -12 dB). Those legacy kick-only offsets are ignored here so full-scene Minstrel exports and transitions stay balanced.
 */
export function sceneGainDbOf(entry: SceneGainEntry): number {
  if (typeof entry === 'number') return Number.isFinite(entry) ? entry : 0;
  if (entry && typeof entry === 'object') {
    if (entry.source === 'kick-match' && entry.match?.basis === 'kick') return 0;
    if (typeof entry.gainDb === 'number' && Number.isFinite(entry.gainDb)) return entry.gainDb;
  }
  return 0;
}

/** The gains of the last songs that were measured. */
const balances = new Map<string, ReadonlyMap<string, number>>();

/** Measure BS.1770-4 gated integrated loudness (LUFS) and sample peak (dBFS) over the musical bars of a rendered float WAV, which begin at `startSeconds`. */
function measureRenderedSceneWav(wavPath: string, startSeconds: number, musicalSeconds: number): { lufs: number | null; peakDb: number } {
  const reader = new WavReader(wavPath);
  try {
    const { sampleRate, channels: srcCh, frames: totalFrames } = reader.info;
    const first = Math.min(totalFrames - 1, Math.round(startSeconds * sampleRate));
    const frames = Math.max(1, Math.min(totalFrames - first, Math.round(musicalSeconds * sampleRate)));
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    let peak = 0;
    for (let pos = 0; pos < frames; pos += CHUNK_FRAMES) {
      const count = Math.min(CHUNK_FRAMES, frames - pos);
      const raw = reader.read(first + pos, count);
      for (let f = 0; f < count; f += 1) {
        const l = raw[f * srcCh];
        const r = raw[f * srcCh + (srcCh > 1 ? 1 : 0)];
        const cl = Number.isFinite(l) ? Math.max(-16, Math.min(16, l)) : 0;
        const cr = Number.isFinite(r) ? Math.max(-16, Math.min(16, r)) : 0;
        left[pos + f] = cl;
        right[pos + f] = cr;
        const m = Math.max(Math.abs(cl), Math.abs(cr));
        if (m > peak) peak = m;
      }
    }
    const power = kWeightedPower([left, right], sampleRate);
    const lufs = integratedLoudness(power, sampleRate);
    const peakDb = peak > 1e-9 ? 20 * Math.log10(peak) : -120;
    return { lufs, peakDb };
  } finally {
    reader.close();
  }
}

interface RenderedScene {
  sceneId: string;
  wav: string;
  /** Where its bars begin in that file, and how long they are. */
  startSec: number;
  musicalSec: number;
  bars: number;
}

/** What a balance was measured of: the project as it is now, its scenes in the song, its silent tracks, and how they were rendered. */
const balanceKey = (t: CoreArrangementTarget, how: string, sceneIds: readonly string[], silent: Iterable<string>): string =>
  JSON.stringify([t.projectId, (t.doc as { seq?: number }).seq ?? 0, how, sceneIds, [...silent].sort()]);

/** The linear gains that make all scenes of a song equally loud (BS.1770-4, within the limits of `solveKickMatch`), kept under `key`. */
function balancedSceneGains(key: string, scenes: readonly RenderedScene[]): ReadonlyMap<string, number> {
  const profiles = scenes.flatMap((r): KickProfileScene[] => {
    const { lufs, peakDb } = measureRenderedSceneWav(r.wav, r.startSec, r.musicalSec);
    if (lufs === null || !Number.isFinite(lufs)) return [];
    return [{ version: 'core-1', scene_id: r.sceneId, inputs_hash: '', no_kick: true, kel: null, confidence: { value: 0 }, peaks: { true_peak_dbtp: peakDb }, loudness: { integrated_lufs: lufs } }];
  });
  const solved = profiles.length > 1 ? solveKickMatch({ version: 'core-1', scenes: profiles }, { matchOn: 'overall', bars: Object.fromEntries(scenes.map(({ sceneId, bars }) => [sceneId, bars])) }) : null;
  const gains = new Map((solved?.status === 'matched' ? solved.scenes : []).flatMap(({ sceneId, gainDb }) => (typeof gainDb === 'number' && Number.isFinite(gainDb) ? [[String(sceneId), dbToLinear(gainDb)] as const] : [])));
  if (balances.size > 16) balances.clear();
  balances.set(key, gains);
  return gains;
}

type SceneFile = { sceneId: string; wav: string };

/**
 * The balance of a song that plays as it is arranged, from its own render: files as long as the song, one for each scene, with all
 * its singing. `known` is the one that was measured since the project last changed.
 */
export function songBalance(t: CoreArrangementTarget, timeline: StempackTimelineInput, silent: Iterable<string>): { known?: ReadonlyMap<string, number>; measure(files: readonly SceneFile[]): ReadonlyMap<string, number> } {
  let qn = 0;
  const places = new Map(timeline.sections.flatMap(({ sceneId, lengthBars, meter }) => {
    const [from, long] = [qn, (lengthBars * meter.num * 4) / meter.den].map((beats) => (beats * 60) / timeline.bpm);
    qn += (lengthBars * meter.num * 4) / meter.den;
    return sceneId && lengthBars > 0 ? [[sceneId, { startSec: from, musicalSec: long, bars: lengthBars }] as const] : [];
  }));
  const key = balanceKey(t, 'as arranged', [...places.keys()], silent);
  return {
    known: balances.get(key),
    measure: (files) => balancedSceneGains(key, files.flatMap((file) => { const place = places.get(file.sceneId); return place ? [{ ...file, ...place }] : []; })),
  };
}

export const withGains = (files: readonly SceneFile[], gains: ReadonlyMap<string, number>): (SceneFile & { gain?: number })[] =>
  files.map((file) => ({ ...file, gain: gains.get(file.sceneId) }));

/** Whether nobody has set a level for any of these scenes (legacy kick-only gains do not count): then they are made equally loud. */
function hasNoSceneLevels(sceneIds: readonly string[], scenesById: ReadonlyMap<string, CoreScene>, sceneGains: SceneGainsMap): boolean {
  return new Set(sceneIds).size > 1 && sceneIds.every((id) => {
    const level = scenesById.get(id)?.levelDb;
    return Math.abs((typeof level === 'number' && Number.isFinite(level) ? level : 0) + sceneGainDbOf(sceneGains[id])) < 0.05;
  });
}

export interface CanonicalMinstrelTimeline<T extends StempackTimelineInput = StempackTimelineInput> {
  timeline: T;
  fullSceneMode: boolean;
  /** The song plays as it is arranged, and its scenes are made equally loud. In `fullSceneMode` that is seen to there. */
  balanceScenes: boolean;
  sceneGains: SceneGainsMap;
}

/**
 * True when `arrDoc` applies linear arrangement shaping (per-variant layer masks/fades/splits, repeated scene sections,
 * or non-canonical section bar lengths) rather than playing each unique scene once in full.
 */
export function hasLinearArrangementShaping(
  t: CoreArrangementTarget,
  baseTimeline: StempackTimelineInput,
  arrDoc: ArrangementDoc | null,
): boolean {
  const played = baseTimeline.sections.filter((s) => s.lengthBars > 0 && Boolean(s.sceneId));
  if (!played.length) return false;
  const scenesById = new Map(coreScenes(t.doc.project).map(({ scene }) => [scene.id, scene]));
  const uniqueIds = new Set(played.map((s) => s.sceneId));
  if (played.length !== uniqueIds.size) return true;
  if (Number(baseTimeline.pickupBars ?? 0) > 0) return true;
  for (const sec of played) {
    const scene = sec.sceneId ? scenesById.get(sec.sceneId) : undefined;
    if (scene && sec.lengthBars !== scene.lengthBars) return true;
  }
  if (arrDoc?.variants && arrDoc?.instances) {
    const usedVariantIds = new Set(Object.values(arrDoc.instances).map((inst) => inst.variantId));
    for (const vid of usedVariantIds) {
      const variant = arrDoc.variants[vid as keyof typeof arrDoc.variants] as { layers?: Record<string, unknown> } | undefined;
      if (variant?.layers && Object.keys(variant.layers).length > 0) return true;
    }
  }
  return false;
}

/**
 * Build the canonical 1-section-per-unique-scene timeline when `arrDoc` has linear arrangement shaping; otherwise
 * return `baseTimeline` untouched (`fullSceneMode: false`), with the word whether its scenes are to be made equally loud.
 */
export function resolveCanonicalMinstrelTimeline<T extends StempackTimelineInput>(
  t: CoreArrangementTarget,
  baseTimeline: T,
  arrDoc: ArrangementDoc | null,
): CanonicalMinstrelTimeline<T> {
  const sceneGains = (arrDoc?.sceneGains as SceneGainsMap | undefined) ?? {};
  const scenesById = new Map(coreScenes(t.doc.project).map(({ scene }) => [scene.id, scene]));
  if (!hasLinearArrangementShaping(t, baseTimeline, arrDoc)) {
    const played = baseTimeline.sections.flatMap((s) => (s.lengthBars > 0 && s.sceneId ? [s.sceneId] : []));
    return { timeline: baseTimeline, fullSceneMode: false, balanceScenes: hasNoSceneLevels(played, scenesById, sceneGains), sceneGains };
  }
  const catalogNames = new Map(coreSceneCatalog(t.doc.project).scenes.map((s) => [String(s.id), s.name]));
  const seen = new Set<string>();
  const uniqueScenes: CoreScene[] = [];
  for (const sec of baseTimeline.sections) {
    if (sec.lengthBars <= 0 || !sec.sceneId || seen.has(sec.sceneId)) continue;
    const scene = scenesById.get(sec.sceneId);
    if (!scene) continue;
    seen.add(sec.sceneId);
    uniqueScenes.push(scene);
  }
  if (!uniqueScenes.length) {
    return { timeline: baseTimeline, fullSceneMode: false, balanceScenes: false, sceneGains };
  }
  const canonicalSections: StempackTimelineInput['sections'] = uniqueScenes.map((scene) => ({
    instanceId: `canonical-${scene.id}`,
    label: catalogNames.get(scene.id) ?? scene.name,
    lengthBars: scene.lengthBars,
    meter: { num: scene.meter.num, den: scene.meter.den },
    sceneId: scene.id,
  }));
  return {
    timeline: {
      ...baseTimeline,
      bpm: t.doc.project.tempo,
      pickupBars: 0,
      sections: canonicalSections,
    },
    fullSceneMode: true,
    balanceScenes: false,
    sceneGains,
  };
}

export interface RenderCanonicalScenesOptions {
  folder: string;
  unsung?: ReadonlySet<string>;
  around?: ReadonlySet<string>;
  silentTrackIds?: ReadonlySet<string>;
  sceneGains?: SceneGainsMap;
  tail: boolean;
  signal: AbortSignal;
  say(message: string, percent: number): void;
}

/**
 * Render each canonical scene in `timeline` with ALL of its active scene-level tracks playing (ignoring linear
 * Arranger variant fades/masks), and place each scene at its canonical offset in a full-timeline 32-bit float stereo WAV.
 */
export async function renderCanonicalFullSceneWavs(
  t: CoreArrangementTarget,
  timeline: StempackTimelineInput,
  opts: RenderCanonicalScenesOptions,
): Promise<{ files: { sceneId: string; wav: string }[]; sampleRate: number; songSeconds: number; lengthSeconds: number }> {
  const engine = await coreTransportEngine();
  const scenesById = new Map(coreScenes(t.doc.project).map(({ scene }) => [scene.id, scene]));
  const catalogTracks = coreSceneCatalog(t.doc.project).tracks;
  const allowanceSec = opts.tail ? TAIL_CAP_SECONDS : 1.0;

  let qn = 0;
  const placements = timeline.sections
    .filter((s) => s.lengthBars > 0 && Boolean(s.sceneId))
    .map((sec) => {
      const barQn = (sec.meter.num * 4) / sec.meter.den;
      const startSec = (qn * 60) / timeline.bpm;
      qn += sec.lengthBars * barQn;
      const endSec = (qn * 60) / timeline.bpm;
      return { sceneId: sec.sceneId!, startSec, endSec };
    });
  const songSeconds = (qn * 60) / timeline.bpm;
  const lengthSeconds = songSeconds + allowanceSec;

  const activePlacements = opts.around
    ? placements.filter(({ sceneId }) => opts.around!.has(sceneId))
    : placements;

  let sampleRate = 48_000;
  const made = new Map<string, string>();

  /** The sound of a scene, or null when nothing is left to play in it. The same one is not rendered twice. */
  const renderScene = async (scene: CoreScene, unsung: boolean, i: number, count: number): Promise<string | null> => {
    opts.signal.throwIfAborted();
    const sceneId = scene.id;
    if (scene.tracks.length === 0) return null;

    const exclude = new Set<string>();
    for (const tr of scene.tracks) {
      if (opts.silentTrackIds?.has(tr.id)) exclude.add(tr.id);
    }
    if (unsung) {
      for (const tr of catalogTracks) {
        if (String(tr.homeSceneId) === sceneId && isSinging(tr)) exclude.add(String(tr.id));
      }
    }
    let trackIds: string[] | undefined;
    if (exclude.size > 0) {
      const remaining = scene.tracks.filter((tr) => !exclude.has(tr.id));
      if (!remaining.length) return null;
      trackIds = await exportIncludeList(scene, exclude);
    }
    const what = JSON.stringify([sceneId, [...exclude].sort()]);
    const before = made.get(what);
    if (before) return before;

    opts.say(`Rendering scene ${i + 1} of ${count} (${scene.name})`, (45 * i) / Math.max(1, count));

    const renderOnce = async () =>
      engine.sceneRenderOnly(scene.id, {
        loopBars: scene.lengthBars,
        bpm: timeline.bpm,
        timeSigNumerator: scene.meter.num,
        timeSigDenominator: scene.meter.den,
        bitDepth: 32,
        normaliseByRMS: false,
        peakLimitEnabled: false,
        restorePluginState: true,
        initDelayMs: 500,
        pumpMessageLoop: true,
        messageLoopMs: 300,
        endAllowanceSeconds: allowanceSec,
        ...(trackIds ? { trackIds } : {}),
      });

    let reply = await renderOnce();
    const d0 = (reply.data ?? {}) as { success?: boolean; outputPath?: string; errorCode?: string; retryable?: boolean; errorMessage?: string; error?: string };
    const retryable = !reply.ok
      ? false
      : isRetryableRenderRefusal(d0 as never) || (d0.success === false && d0.errorCode === 'PLUGINS_NOT_READY' && d0.retryable === true);
    if (retryable) {
      opts.say(`Waiting for plug-ins in ${scene.name}…`, (45 * i) / Math.max(1, count));
      await new Promise((res) => setTimeout(res, 1500));
      await waitForQuietPeriod({ maxWaitMs: 30_000, sleep: (ms) => new Promise((res) => setTimeout(res, ms)) });
      opts.signal.throwIfAborted();
      reply = await renderOnce();
    }
    const d = (reply.data ?? {}) as { success?: boolean; outputPath?: string; errorMessage?: string; error?: string };
    if (!reply.ok || d.success === false || !d.outputPath) {
      throw Error(`Render of scene '${scene.name}' failed: ${d.errorMessage || d.error || reply.error || 'the audio engine reported a failure'}`);
    }
    const probe = new WavReader(d.outputPath);
    sampleRate = probe.info.sampleRate;
    probe.close();
    made.set(what, d.outputPath);
    return d.outputPath;
  };

  // When a project has not manually adjusted scene levels (or only carried legacy isolated-kick `basis: 'kick'` sceneGains),
  // solve pure-linear BS.1770-4 overall-loudness trims (`solveKickMatch` `matchOn: 'overall'`) across ALL scenes of the song,
  // with their singing, so every scene exports and generates transitions at the same balanced energy without limiter squash.
  let gains: ReadonlyMap<string, number> = new Map();
  if (hasNoSceneLevels(placements.map(({ sceneId }) => sceneId), scenesById, opts.sceneGains ?? {})) {
    const key = balanceKey(t, 'each scene', placements.map(({ sceneId }) => sceneId), opts.silentTrackIds ?? []);
    const known = opts.around ? balances.get(key) : undefined;
    const scenes: RenderedScene[] = [];
    for (const [i, { sceneId, startSec, endSec }] of (known ? [] : placements).entries()) {
      const scene = scenesById.get(sceneId);
      const wav = scene ? await renderScene(scene, false, i, placements.length) : null;
      if (scene && wav) scenes.push({ sceneId, wav, startSec: 0, musicalSec: Math.max(0.5, endSec - startSec), bars: Math.max(1, scene.lengthBars) });
    }
    gains = known ?? balancedSceneGains(key, scenes);
  }

  const rendered: { sceneId: string; cacheWav: string; startSec: number; gain: number }[] = [];
  for (const [i, { sceneId, startSec }] of activePlacements.entries()) {
    const scene = scenesById.get(sceneId);
    const cacheWav = scene ? await renderScene(scene, opts.unsung?.has(sceneId) ?? false, i, activePlacements.length) : null;
    if (!scene || !cacheWav) continue;
    const levelDb = typeof scene.levelDb === 'number' && Number.isFinite(scene.levelDb) ? scene.levelDb : 0;
    const linearGain = gains.get(sceneId) ?? dbToLinear(levelDb + sceneGainDbOf(opts.sceneGains?.[sceneId]));
    rendered.push({ sceneId, cacheWav, startSec, gain: Number.isFinite(linearGain) ? linearGain : 1 });
  }

  if (!rendered.length) {
    throw Error('Without its singing this song has nothing to make a transition from. No transition was asked for.');
  }

  const totalFrames = Math.max(1, Math.round(lengthSeconds * sampleRate));
  const channels = 2;
  const dataBytes = totalFrames * channels * 4;
  const files: { sceneId: string; wav: string }[] = [];

  for (let i = 0; i < rendered.length; i += 1) {
    opts.signal.throwIfAborted();
    const { sceneId, cacheWav, startSec, gain } = rendered[i];
    const outPath = path.join(opts.folder, `canonical-scene-${i + 1}.wav`);
    const reader = new WavReader(cacheWav);
    const fd = fs.openSync(outPath, 'w');
    try {
      const head = Buffer.from(
        buildWav(
          {
            audioFormat: 3,
            channels,
            sampleRate,
            byteRate: sampleRate * channels * 4,
            blockAlign: channels * 4,
            bitsPerSample: 32,
            fmtChunkSize: 16,
            dataStart: 44,
            dataSize: dataBytes,
          },
          new Uint8Array(0),
        ),
      );
      head.writeUInt32LE(36 + dataBytes, 4);
      head.writeUInt32LE(dataBytes, 40);
      fs.writeSync(fd, head);

      const startFrame = Math.max(0, Math.round(startSec * sampleRate));
      const srcFrames = reader.info.frames;
      const srcCh = reader.info.channels;
      let nonFiniteCount = 0;
      let firstNonFiniteFrame = -1;
      let clampedPeakCount = 0;

      for (let pos = 0; pos < totalFrames; pos += CHUNK_FRAMES) {
        const count = Math.min(CHUNK_FRAMES, totalFrames - pos);
        const buf = new Float32Array(count * channels);
        const overlapStart = Math.max(pos, startFrame);
        const overlapEnd = Math.min(pos + count, startFrame + srcFrames);
        if (overlapEnd > overlapStart) {
          const srcOffset = overlapStart - startFrame;
          const overlapLen = overlapEnd - overlapStart;
          const raw = reader.read(srcOffset, overlapLen);
          const dstOffset = (overlapStart - pos) * channels;
          for (let f = 0; f < overlapLen; f += 1) {
            const rawL = raw[f * srcCh];
            const rawR = raw[f * srcCh + (srcCh > 1 ? 1 : 0)];
            if (!Number.isFinite(rawL) || !Number.isFinite(rawR)) {
              nonFiniteCount += (!Number.isFinite(rawL) ? 1 : 0) + (!Number.isFinite(rawR) ? 1 : 0);
              if (firstNonFiniteFrame < 0) firstNonFiniteFrame = srcOffset + f;
            }
            let l = Number.isFinite(rawL) ? rawL * gain : 0;
            let r = Number.isFinite(rawR) ? rawR * gain : 0;
            if (!Number.isFinite(l)) l = 0;
            if (!Number.isFinite(r)) r = 0;
            if (Math.abs(l) > 16 || Math.abs(r) > 16) {
              clampedPeakCount += 1;
              l = Math.max(-16, Math.min(16, l));
              r = Math.max(-16, Math.min(16, r));
            }
            buf[dstOffset + f * 2] = l;
            buf[dstOffset + f * 2 + 1] = r;
          }
        }
        fs.writeSync(fd, new Uint8Array(buf.buffer));
      }
      if (nonFiniteCount > 0 || clampedPeakCount > 0) {
        const sceneLabel = scenesById.get(sceneId)?.name ?? sceneId;
        console.warn(
          `[canonical-full-scenes] Sanitized scene '${sceneLabel}' (${sceneId}): ${nonFiniteCount} non-finite (NaN/Inf) sample(s)` +
            `${firstNonFiniteFrame >= 0 ? ` (first at frame ${firstNonFiniteFrame}, ${(firstNonFiniteFrame / sampleRate).toFixed(3)}s)` : ''}` +
            `, ${clampedPeakCount} runaway (> +24 dBFS) frame(s) clamped.`,
        );
      }
    } finally {
      fs.closeSync(fd);
      reader.close();
    }
    files.push({ sceneId, wav: outPath });
  }

  return { files, sampleRate, songSeconds, lengthSeconds };
}
