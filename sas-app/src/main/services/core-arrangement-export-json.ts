/**
 * The export's `<name> - export.json`: the arrangement export contract (sas-arranger packages/contract/export, format
 * 1.5) written for a project of the engine core. {@link readExportSong} takes the song as it is when the render starts;
 * {@link exportJsonOf} puts the file together once the audio is finished. The contract's own code works out the
 * sections, the hashes and the score; this names where the core keeps what it asks for.
 */
import { randomUUID } from 'crypto';
import * as os from 'os';
import * as path from 'path';
import { CONTRACT_VERSION, exportPickup, lowerLiteral, type LoopNote, type LoweredArrangement, type SceneCatalog, type ScoreSceneHarmonyInput } from '@signalsandsorcery/arranger-contract';
import type { ArrangementExportMaster, ArrangementExportSummary } from '../../shared/types/arrangement-editor.types';
import type { SongLyrics } from '../../shared/types/song-lyrics.types';
import { defaultSlotName } from '../tools/lib/resolver-source';
import { TAIL_CAP_SECONDS, TAIL_FLOOR_DBFS, type ArrangementExportOptions } from './arranger/arrangement-export-plan';
import { buildExportScore, exportChordOf } from './arranger/arrangement-export-score';
import { bundlePath, exportArrangementHashes, exportRevision, fileLayerIds, pathFreeText, withoutPath, type ExportRevision } from './arranger/arrangement-export-sidecar';
import type { MasterReport } from './arranger/audio-tool-master';
import type { ExportAudioFacts } from './arranger/export-audio-facts';
import { readCoreArrangement } from './core-arrangement-doc';
import type { CoreArrangementTarget, CoreArrangementTrackState } from './core-arrangement-transport';
import { coreScenes, TICKS_PER_QUARTER, type CoreProjectModel, type CoreScene } from './core-document';
import { activeCoreDocument, peekCoreDocumentStore } from './core-document-runtime';
import { readCoreSongLyrics } from './core-song-lyrics';

export const EXPORT_JSON_VERSION = '1.5.0';
/** Every feature of the format this writer knows (SPEC.md "Exporter"). */
const WRITES = ['mix', 'master', 'stems', 'editableStems', 'pickup', 'score', 'notes', 'roles', 'lyrics', 'harmony', 'tuning'];
type DescribedKind = 'mix' | 'master' | 'stem' | 'editable';
type ExportedFile = ArrangementExportSummary['files'][number];

/** The files the format describes: a stem package and a song for the player describe themselves. */
export function isDescribed(file: ExportedFile): file is ExportedFile & { kind: DescribedKind; bitDepth: number; sampleRate: number } {
  return ['mix', 'master', 'stem', 'editable'].includes(file.kind) && file.bitDepth !== null && file.sampleRate !== null;
}

/** The song as the render starts: nothing changed afterwards gets into its description. */
export interface ExportSong {
  id: string;
  name: string;
  project: { id: string; name: string; bpm: number };
  revision: ExportRevision;
  lowered: LoweredArrangement;
  catalog: SceneCatalog;
  /** Null: the score is not asked for. */
  score: { harmony: Record<string, ScoreSceneHarmonyInput>; lyrics: SongLyrics | null; notes: Record<string, LoopNote[]> | null } | null;
  scenes: readonly CoreScene[];
}

function harmonyOf(scene: CoreScene): ScoreSceneHarmonyInput {
  return {
    key: scene.key ? { tonic: scene.key.tonic, mode: scene.key.mode } : null,
    chords: scene.chords.segments.map((s) => ({ startQn: s.start / TICKS_PER_QUARTER, endQn: s.end / TICKS_PER_QUARTER, ...exportChordOf(s.root, s.quality) })),
  };
}

/** Every layer's part, in quarter notes from its loop's start. */
async function notesOf(scenes: readonly CoreScene[]): Promise<Record<string, LoopNote[]>> {
  const tracks = scenes.flatMap((s) => s.tracks).filter((t) => !!t.clipId);
  const store = peekCoreDocumentStore();
  if (!store) throw new Error('the notes could not be read');
  const read = tracks.length > 0 ? await store.getClips(tracks.map((t) => t.clipId)) : { ok: true as const, data: [] };
  if (!read.ok) throw new Error(`the notes could not be read (${read.error})`);
  const clips = new Map(read.data.map((c) => [c.id, c.notes]));
  return Object.fromEntries(
    tracks.flatMap((t) => {
      const notes = clips.get(t.clipId);
      if (!notes || notes.length === 0) return [];
      const part = [...notes].sort((a, b) => a.start - b.start || a.pitch - b.pitch);
      return [[t.id, part.map((n) => ({ startTime: n.start / TICKS_PER_QUARTER, duration: n.dur / TICKS_PER_QUARTER, pitch: n.pitch, velocity: n.vel }))]];
    })
  );
}

/** Reads the song to describe; throws with the reason when something the description needs cannot be read. */
export async function readExportSong(t: CoreArrangementTarget, asked: { score: boolean; notes: boolean }): Promise<ExportSong> {
  const read = await readCoreArrangement();
  if (!read.ok) throw new Error(read.error);
  const project: CoreProjectModel | undefined = activeCoreDocument()?.doc.project;
  if (!project || project.id !== t.doc.project.id || read.data.arrangementId !== t.arrangementId) throw new Error('the open arrangement changed');
  const { doc, seq, catalog, summary } = read.data;
  const scenes = coreScenes(project).map(({ scene }) => scene);
  let score: ExportSong['score'] = null;
  if (asked.score) {
    const lyrics = await readCoreSongLyrics(t.arrangementId);
    if (!lyrics.ok) throw new Error(`the lyrics could not be read (${lyrics.error})`);
    score = {
      harmony: Object.fromEntries(scenes.map((s) => [s.id, harmonyOf(s)])),
      lyrics: lyrics.data.doc,
      notes: asked.notes ? await notesOf(scenes) : null,
    };
  }
  return {
    id: t.arrangementId,
    name: summary.name,
    project: { id: project.id, name: project.name, bpm: project.tempo },
    revision: exportRevision(seq, doc),
    lowered: lowerLiteral(doc, catalog),
    catalog,
    score,
    scenes,
  };
}

/** The buses heard, by the engine's keys, with the effects on them. */
function busesOf(scenes: readonly CoreScene[], tracks: readonly CoreArrangementTrackState[], installed: (classId: string) => { name: string; version: string | null } | null) {
  const out = new Map<string, { busKey: string; fx: Array<{ name: string; pluginId: string; enabled: boolean; version: string | null }> }>();
  for (const { busKey, sceneId, trackId } of tracks) {
    if (busKey === null || out.has(busKey)) continue;
    const scene = scenes.find((s) => s.id === sceneId);
    const busId = scene?.tracks.find((x) => x.id === trackId)?.busId;
    const chain = scene?.buses.find((b) => b.id === busId)?.chain ?? [];
    out.set(busKey, {
      busKey,
      fx: chain.filter((slot) => slot.type === 'external' || slot.type === 'builtin').map((slot) => {
        const id = slot.type === 'external' ? slot.fields.identifier : slot.fields.builtin;
        const pluginId = typeof id === 'string' ? id : slot.type;
        const known = slot.type === 'external' ? installed(pluginId) : null;
        return { name: known?.name ?? defaultSlotName(slot), pluginId, enabled: slot.enabled, version: known?.version ?? null };
      }),
    });
  }
  return [...out.values()];
}

export interface ExportJsonInput {
  song: ExportSong;
  options: ArrangementExportOptions;
  name: string;
  folder: string;
  startedAt: Date;
  /** The rate the song was rendered at. */
  sampleRate: number;
  lengthSeconds: number;
  /** The audio files kept, each with what it holds. */
  files: Array<{ file: ExportedFile & { kind: DescribedKind; bitDepth: number; sampleRate: number }; trackKeys?: string[]; busKeys?: string[] }>;
  /** Read back from `files`, in their order. */
  audio: ExportAudioFacts;
  tracks: readonly CoreArrangementTrackState[];
  master: { report: MasterReport; preset: string; resampled: ArrangementExportMaster['resampled'] } | null;
  planId: string;
  abletonBundle: string | null;
  staleStemsRendered: number;
  warnings: readonly string[];
  appVersion: string | null;
  installed: (classId: string) => { name: string; version: string | null } | null;
}

/** The whole file as one value. */
export function exportJsonOf(input: ExportJsonInput): Record<string, unknown> {
  const { song, options, folder, audio, sampleRate } = input;
  const { lowered, catalog } = song;
  const { bpm } = song.project;
  const pathFree = options.pathFree === true;
  const text = (s: string): string => (pathFree ? pathFreeText(s, { folder, home: os.homedir() }) : s);
  const hashes = exportArrangementHashes({ lowered, bpm, sampleRate });
  const pickup = exportPickup(lowered, bpm, sampleRate);
  const score = song.score ? buildExportScore({ lowered, catalog, bpm, sampleRate, timingHash: hashes.timingHash, notes: song.score.notes, lyrics: song.score.lyrics, scenes: song.score.harmony }) : null;
  const { destination, ...choices } = { ...options, name: input.name, pathFree, score: score !== null, scoreNotes: !!song.score?.notes };
  const side = (x: MasterReport['input']) => (pathFree ? withoutPath(x) : x);
  return {
    $schema: `https://signalsandsorcery.com/contract/arrangement-export/${EXPORT_JSON_VERSION}/schema.json`,
    exportVersion: EXPORT_JSON_VERSION,
    exportId: randomUUID(),
    schema: 'sas-arrangement-export/1',
    renderedAt: input.startedAt.toISOString(),
    project: song.project,
    arrangement: {
      id: song.id,
      name: song.name,
      planId: input.planId,
      instances: hashes.sections.map((s) => ({ instanceId: s.id, label: s.label, startFrame: s.startFrame, lengthFrames: s.lengthFrames })),
      revision: song.revision,
      endFrame: hashes.endFrame,
      ...(pickup ? { pickup } : {}),
    },
    contractVersion: CONTRACT_VERSION,
    timingHash: hashes.timingHash,
    arrangementHash: hashes.arrangementHash,
    ...(score ?? {}),
    exporter: { name: 'signals-and-sorcery', version: input.appVersion, writes: WRITES },
    engine: { sha256: null },
    sampleRate,
    lengthSeconds: input.lengthSeconds,
    options: { ...(pathFree ? {} : { destination }), ...choices },
    name: input.name,
    tail: options.tail?.mode === 'fixed' ? options.tail : { mode: 'auto', capSeconds: TAIL_CAP_SECONDS, floorDbfs: TAIL_FLOOR_DBFS },
    files: input.files.map(({ file, trackKeys, busKeys }, i) => {
      const layerIds = fileLayerIds({ kind: file.kind, trackKeys, busKeys }, input.tracks);
      return {
        kind: file.kind,
        label: file.label,
        file: bundlePath(folder, file.path),
        ...audio.files[i],
        sampleRate: file.sampleRate,
        bitDepth: file.bitDepth,
        peakDbfs: file.peakDbfs,
        ...(layerIds ? { layerIds } : {}),
        startFrame: 0,
        latencyMs: 0,
      };
    }),
    master: input.master
      ? {
          ...input.master.report,
          input: side(input.master.report.input),
          output: side(input.master.report.output),
          warnings: input.master.report.warnings.map((w) => ({ ...w, message: text(w.message) })),
          preset: input.master.preset,
          resampled: input.master.resampled,
        }
      : null,
    nullTest: audio.nullTest ? { ...audio.nullTest, mismatches: audio.nullTest.mismatches.map(text) } : null,
    monoContent: audio.monoContent,
    buses: busesOf(song.scenes, input.tracks, input.installed),
    abletonBundle: input.abletonBundle !== null && pathFree ? path.basename(input.abletonBundle) : input.abletonBundle,
    staleStemsRendered: input.staleStemsRendered,
    warnings: input.warnings.map(text),
  };
}
