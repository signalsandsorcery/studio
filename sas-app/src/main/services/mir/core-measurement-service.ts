/**
 * S-643 (ADR 0006 amendment S-643 RM4, RM7): `measureScope` on a project of the engine core. The same envelopes as
 * measurement-service.ts, read from the open document instead of the music database:
 *
 *   structural-1 / midi-1 → the document (scene geometry, `Scene.key`, `Scene.chords` as the legacy progression,
 *     `app.genre`, each track's role, owning panel and `app.plugins` record, and its clip's notes);
 *   lufs-1 / silence-1 / tempo-1 / key-1 → ONE honest render (`eval/mix-honest-v1`) on the core, analysed by
 *     sas-audio-tool as today; the content hash is the core's scene basis (the render's own, or `scene.renderBasis`
 *     for `render: false`);
 *   rf-1 → `unsupported` (no honest stem cache on core projects yet);
 *   kp-2 → `unsupported` (as today).
 *
 * Envelopes are stored as D27 cache values (`app/measurement:<id>`, core-render-records.ts), best effort.
 * Declared differences: `presetName` is null (the core keeps no Surge preset row), and a track's `kind` is `sample`
 * when it carries `app.sample`, else `synth` (the core has one track kind).
 */

import type { Measurement, MeasurementId, MeasurementSubject, MeasurementValue, MeasurementValues } from '../../../shared/types/measurement.types';
import { EVAL_MIX_HONEST_RECIPE } from '../../../shared/types/measurement.types';
import { HARMONIC_INSTRUMENT_TYPES, type InstrumentType } from '../../../music-engine/constants/instrument-classification';
import { detectKey } from '../../../music-engine/harmonic-rules-engine';
import { checkContractMidiConsistency, type HarmonicTrackMidi } from '../../../music-engine/services/contract-midi-consistency';
import { TICKS_PER_QUARTER, findCoreScene, type CoreClip, type CoreDocument, type CoreScene, type CoreTrack } from '../core-document';
import { legacyFromCore } from '../core-chords';
import { coreSceneGenre, coreTrackRole } from '../core-meta';
import { corePluginRecords } from '../core-plugin-hosting';
import { isCoreProjectSampleId } from '../core-project-samples';
import { isLibraryEntryId } from '../loop-library-index';
import { latestCoreMeasurements, saveCoreMeasurement, type CoreRenderCacheClient } from '../core-render-records';
import { measureHonestRender, RENDER_MEASUREMENT_IDS, type AcousticAnalyzers } from './acoustic-measurements';
import { honestMixRenderOptions, renderHonestMix, type HonestRenderEngine, type HonestRenderOutcome } from './eval-render';
import { buildMeasurement, failedMeasurement, sha256OfFacts } from './measurement-envelope';
import { chordSlotToString } from './midi-measurement';
import { M0_MEASURABLE_IDS, type MeasureScopeResult, type RenderReport } from './measurement-service';
import type { Thresholds } from './thresholds';

export interface CoreMeasureScopeRequest {
  sceneId: string;
  /** A core track uuid; null for the scene. */
  trackId: string | null;
  ids: readonly MeasurementId[];
  render: boolean;
}

export interface CoreMeasureScopeDeps {
  doc: CoreDocument;
  thresholds: Thresholds;
  engine(): Promise<HonestRenderEngine>;
  sampleRate(): Promise<number>;
  /** The scene's clips' notes, by clip id (`project.clips`). */
  clips(clipIds: readonly string[]): Promise<CoreClip[]>;
  cache: CoreRenderCacheClient;
  analyzers?: AcousticAnalyzers;
}

const STRUCTURAL = { tool: 'sas-app', command: 'structural-reader' } as const;
const MIDI = { tool: 'sas-app', command: 'midi-checkers' } as const;

function timeSignatureOf(scene: CoreScene): string {
  return `${scene.meter.num}/${scene.meter.den}`;
}

function subjectFor(req: CoreMeasureScopeRequest, kind: MeasurementSubject['kind'], recipe: string | null): MeasurementSubject {
  return { kind, sha256: '', contentHash: null, recipe, grid: null, sceneId: req.sceneId, trackId: req.trackId };
}

function trackFacts(t: CoreTrack, notesOf: (clipId: string) => number): Record<string, MeasurementValue> {
  const sample = t.meta['app.sample'];
  const records = [...corePluginRecords(t).entries()];
  const first = t.chain[0] ? records.find(([slot]) => slot === t.chain[0]?.id)?.[1] : undefined;
  const base = {
    id: t.id,
    name: t.name,
    role: coreTrackRole(t),
    pluginId: typeof t.meta['app.owner'] === 'string' && t.meta['app.owner'] !== '' ? t.meta['app.owner'] : null,
    muted: t.muted,
    volume: t.levelDb,
    pan: t.pan,
  };
  if (sample !== null && typeof sample === 'object' && !Array.isArray(sample)) {
    const s = sample as Record<string, unknown>;
    const id = typeof s.sampleId === 'string' ? s.sampleId : null;
    return {
      ...base,
      kind: 'sample',
      sampleId: id,
      sampleFilename: typeof s.filename === 'string' ? s.filename : null,
      sampleOrigin: id === null ? null : isLibraryEntryId(id) ? 'pack' : isCoreProjectSampleId(id) ? 'import' : null,
    };
  }
  return {
    ...base,
    kind: 'synth',
    instrumentPluginId: first?.pluginId ?? null,
    instrumentName: first?.name ?? null,
    presetName: null,
    hasNotes: notesOf(t.clipId) > 0,
  };
}

/** structural-1 from the document. */
export function measureStructuralCore(doc: CoreDocument, req: CoreMeasureScopeRequest, clips: readonly CoreClip[]): Measurement {
  const params: MeasurementValues = { scope: req.trackId === null ? 'scene' : 'track' };
  const empty = subjectFor(req, req.trackId === null ? 'scene' : 'track', null);
  const place = findCoreScene(doc.project, req.sceneId);
  if (!place) return failedMeasurement('structural-1', empty, STRUCTURAL, params, 'error', `scene ${req.sceneId} is not a scene of this project`);
  const scene = place.scene;
  const tracks = scene.tracks.filter((t) => req.trackId === null || t.id === req.trackId);
  if (req.trackId !== null && tracks.length === 0) {
    return failedMeasurement('structural-1', empty, STRUCTURAL, params, 'error', `track ${req.trackId} is not a track of scene ${req.sceneId}`);
  }
  const counts = new Map(clips.map((c) => [c.id, c.notes.length]));
  const facts = tracks.map((t) => trackFacts(t, (id) => counts.get(id) ?? 0));
  const roles = [...new Set(facts.map((t) => t.role).filter((r): r is string => typeof r === 'string' && r !== ''))].sort();
  const legacy = legacyFromCore(scene);
  const values: MeasurementValues = {
    sceneId: scene.id,
    sceneName: scene.name,
    sceneType: scene.kind.type,
    bars: scene.lengthBars,
    timeSignature: timeSignatureOf(scene),
    meterNumerator: scene.meter.num,
    meterDenominator: scene.meter.den,
    bpm: doc.project.tempo,
    key: scene.key ? { tonic: scene.key.tonic, mode: scene.key.mode } : null,
    chords: legacy ? (legacy.chords.map((c) => ({ ...c })) as MeasurementValue) : null,
    genre: coreSceneGenre(scene),
    roles,
    trackCount: facts.length,
    tracks: facts,
  };
  const grid = { bpm: doc.project.tempo, bars: scene.lengthBars, timeSignature: timeSignatureOf(scene) };
  return buildMeasurement({ id: 'structural-1', subject: { ...empty, sha256: sha256OfFacts(values), grid }, producedBy: STRUCTURAL, params, status: 'ok', values });
}

/** midi-1 from the document: the contract chords and the harmonic tracks' notes. */
export function measureMidiCore(doc: CoreDocument, req: CoreMeasureScopeRequest, clips: readonly CoreClip[]): Measurement {
  const empty = subjectFor(req, 'scene', null);
  const place = findCoreScene(doc.project, req.sceneId);
  if (!place) return failedMeasurement('midi-1', empty, MIDI, {}, 'error', `scene ${req.sceneId} is not a scene of this project`);
  const scene = place.scene;
  const qn = (scene.meter.num * 4) / scene.meter.den;
  const beatsPerBar = Number.isInteger(qn) ? qn : null;
  const params: MeasurementValues = { beatsPerBar };
  const stored: unknown[] = legacyFromCore(scene)?.chords ?? [];
  const chordStrings = stored.map(chordSlotToString).filter((c): c is string => c !== null);
  let chordKey: MeasurementValue = null;
  if (chordStrings.length > 0) {
    try {
      const key = detectKey(chordStrings);
      chordKey = key ? { tonic: key.tonic, mode: key.mode } : null;
    } catch {
      chordKey = null;
    }
  }
  const byId = new Map(clips.map((c) => [c.id, c]));
  const harmonic: HarmonicTrackMidi[] = scene.tracks
    .map((t) => ({ t, role: coreTrackRole(t) }))
    .filter(({ role }) => role !== null && HARMONIC_INSTRUMENT_TYPES.has(role as InstrumentType))
    .map(({ t, role }) => ({
      trackName: t.name,
      ...(role ? { role } : {}),
      notes: (byId.get(t.clipId)?.notes ?? []).map((n) => ({ pitch: n.pitch, startTime: n.start / TICKS_PER_QUARTER })),
    }))
    .filter((t) => t.notes.length > 0);
  let consistency: MeasurementValue = null;
  if (stored.length > 0 && harmonic.length > 0 && beatsPerBar !== null) {
    const result = checkContractMidiConsistency(stored, scene.lengthBars, harmonic, { beatsPerBar });
    consistency = { consistent: result.consistent, judgedBars: result.judgedBars, mismatchBars: result.mismatches.map((m) => m.bar) };
  }
  const values: MeasurementValues = { chordKey, chords: chordStrings, chordCount: chordStrings.length, harmonicTrackCount: harmonic.length, consistency };
  const nothing = chordStrings.length === 0 && harmonic.length === 0;
  return buildMeasurement({
    id: 'midi-1',
    subject: { ...empty, sha256: sha256OfFacts({ sceneId: req.sceneId, ...values }) },
    producedBy: MIDI,
    params,
    status: nothing ? 'insufficient_signal' : 'ok',
    values,
    ...(nothing ? { reason: 'the scene has no contract chords and no harmonic notes' } : {}),
  });
}

function toReport(outcome: HonestRenderOutcome): RenderReport {
  if (!outcome.ok) return outcome;
  return {
    ok: true,
    recipe: outcome.recipe,
    outputPath: outcome.outputPath,
    preTrimPeakDb: outcome.preTrimPeakDb,
    appliedTrimDb: outcome.appliedTrimDb,
    durationSeconds: outcome.durationSeconds,
    warnings: outcome.warnings,
  };
}

/** Measure one scope of a core project. Never throws: every failure is a non-`ok` measurement. */
export async function measureScopeCore(req: CoreMeasureScopeRequest, deps: CoreMeasureScopeDeps): Promise<MeasureScopeResult> {
  const ids = M0_MEASURABLE_IDS.filter((id) => req.ids.includes(id));
  const out: Measurement[] = [];
  let render: RenderReport | null = null;
  const place = findCoreScene(deps.doc.project, req.sceneId);
  const scene = place?.scene ?? null;
  let clips: CoreClip[] = [];
  if (scene && (ids.includes('structural-1') || ids.includes('midi-1'))) {
    try {
      clips = await deps.clips(scene.tracks.map((t) => t.clipId));
    } catch {
      clips = [];
    }
  }
  const record = async (m: Measurement): Promise<Measurement> => {
    try {
      await saveCoreMeasurement(deps.cache, req.sceneId, req.trackId, m);
    } catch {
      // best effort, as today's store
    }
    return m;
  };
  if (ids.includes('structural-1')) out.push(await record(measureStructuralCore(deps.doc, req, clips)));
  if (ids.includes('midi-1')) {
    out.push(
      req.trackId === null
        ? await record(measureMidiCore(deps.doc, req, clips))
        : failedMeasurement('midi-1', subjectFor(req, 'track', null), MIDI, {}, 'unsupported', 'midi-1 measures a whole scene; ask for it without a track')
    );
  }
  const acoustic = RENDER_MEASUREMENT_IDS.filter((id) => ids.includes(id));
  if (acoustic.length > 0) {
    const fail = (status: 'error' | 'unsupported', reason: string, command = 'scene.renderOnly'): void => {
      for (const id of acoustic) {
        out.push(failedMeasurement(id, subjectFor(req, 'render', EVAL_MIX_HONEST_RECIPE), { tool: 'sas-audio-engine', command }, {}, status, reason));
      }
    };
    if (!scene) {
      fail('error', `scene ${req.sceneId} is not a scene of this project`);
    } else {
      const grid = { bpm: deps.doc.project.tempo, bars: scene.lengthBars, timeSignature: timeSignatureOf(scene) };
      const trackIds = req.trackId ? [req.trackId] : undefined;
      let sampleRate = 48_000;
      try {
        sampleRate = await deps.sampleRate();
      } catch {
        // the engine's rate unknown: the request names the default, as a render would
      }
      const options = honestMixRenderOptions({ ...grid, sampleRate }, trackIds);
      if (!req.render) {
        const now = await deps.cache.renderBasis([{ sceneId: req.sceneId, options: { ...options } }]);
        const contentHash = now.ok ? (now.data[0] ?? null) : null;
        const cached = contentHash === null ? [] : await latestCoreMeasurements(deps.cache, req.sceneId, req.trackId, acoustic, contentHash);
        for (const id of acoustic) {
          out.push(
            cached.find((m) => m.id === id) ??
              failedMeasurement(id, subjectFor(req, 'render', EVAL_MIX_HONEST_RECIPE), { tool: 'sas-audio-tool', command: id }, {}, 'unsupported', 'no cached measurement of this scope as it is now, and rendering was not allowed (render: false)')
          );
        }
      } else {
        let outcome: HonestRenderOutcome;
        try {
          outcome = await renderHonestMix(await deps.engine(), { sceneId: req.sceneId, geometry: { ...grid, sampleRate }, ...(trackIds ? { trackIds } : {}) });
        } catch (err) {
          outcome = { ok: false, status: 'error', reason: `engine unreachable: ${err instanceof Error ? err.message : String(err)}` };
        }
        render = toReport(outcome);
        if (outcome.ok) {
          const measured = await measureHonestRender(outcome, {
            projectId: deps.doc.project.id,
            sceneId: req.sceneId,
            trackId: req.trackId,
            contentHash: outcome.basis ?? null,
            grid,
            ids: acoustic,
            thresholds: deps.thresholds,
            db: null,
            ...(deps.analyzers ? { analyzers: deps.analyzers } : {}),
          });
          for (const m of measured) out.push(await record(m));
        } else {
          fail(outcome.status, outcome.reason);
        }
      }
    }
  }
  if (ids.includes('rf-1')) {
    out.push(
      failedMeasurement(
        'rf-1',
        subjectFor(req, 'stem', null),
        { tool: 'sas-audio-tool', command: 'rhythm' },
        {},
        'unsupported',
        req.trackId === null ? 'rf-1 measures one stem; ask for it with a track' : 'rf-1 reads an honest stem, and core projects have no stem cache yet'
      )
    );
  }
  if (req.ids.includes('kp-2')) {
    out.push(failedMeasurement('kp-2', subjectFor(req, 'stem', null), { tool: 'sas-audio-tool', command: 'kick-profile' }, {}, 'unsupported', 'kp-2 (kick profile) is not wired into measurements in M0'));
  }
  return { measurements: out, render };
}
