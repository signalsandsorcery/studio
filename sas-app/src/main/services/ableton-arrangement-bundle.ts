/**
 * The arrangement's Ableton bundle (`arrangement.json`, source 'local'), from files the arrangement export has
 * just rendered. No project reads: the export hands it the stems and the stem package's timeline.
 *
 * The extension's arrangement planner (sas-ableton-extension/src/plan-arrangement.ts) reads it:
 * - every file is one unwarped clip at 0, as long as the file (the song and what rings on after it), at 0 dB with no
 *   fader mapping (local stems have faders, pans and bus effects baked in and sum to the mix);
 * - panel stems are `kind: 'stem'`, each bussed layer alone before its bus is `kind: 'editable'` (muted), the mix is a
 *   muted `kind: 'reference'`;
 * - cue points mark each section on the quarter-note grid; a pickup (the first bars of the first section) gets its own
 *   cue at 0 and the first section's cue sits at its downbeat.
 *
 * Built beside its place and moved there whole, like the scenes' bundle (`publishBundle`).
 */
import * as crypto from 'crypto';
import { constants } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';

import type {
  AbletonArrangementClip,
  AbletonArrangementCuePoint,
  AbletonArrangementManifest,
  AbletonArrangementTrack,
} from '../../shared/types/ableton-export.types';
import { sanitizeFilename } from '../utils/midi-file-writer';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';
import { assignUniqueBases, publishBundle } from './ableton-bundle';

export interface ArrangementBundleFile {
  /** The rendered WAV to copy. */
  path: string;
  /** The track's name in Live. */
  label: string;
  kind: 'stem' | 'editable' | 'reference';
}

export interface ArrangementBundleInput {
  outputDir: string;
  project: string;
  /** The arrangement's id and revision: the bundle's identity in Live. */
  draftId: string;
  tempoBpm: number;
  sampleRate: number;
  /** How long the files are: the song and its tail. */
  lengthSeconds: number;
  pickupBars: number;
  sections: ReadonlyArray<{ label: string; lengthBars: number; meter: { num: number; den: number } }>;
  files: readonly ArrangementBundleFile[];
  appVersion: string;
  warnings?: readonly string[];
  signal?: AbortSignal;
}

export interface ArrangementBundleResult {
  outputDir: string;
  manifestPath: string;
  tracks: number;
  totalQn: number;
}

/** Quarter notes in one bar of `meter` (4/4 → 4, 6/8 → 3, 7/8 → 3.5). */
export function qnPerBar(meter: { num: number; den: number }): number {
  return meter.den > 0 ? (meter.num * 4) / meter.den : 4;
}

/** The cue points and the total length (quarter notes) of the arrangement's sections. */
export function arrangementGrid(input: Pick<ArrangementBundleInput, 'pickupBars' | 'sections'>): { cuePoints: AbletonArrangementCuePoint[]; totalQn: number } {
  const cuePoints: AbletonArrangementCuePoint[] = [];
  let at = 0;
  const pickup = Math.max(0, Math.floor(input.pickupBars));
  input.sections.forEach((s, i) => {
    const len = s.lengthBars * qnPerBar(s.meter);
    if (i === 0 && pickup > 0) {
      cuePoints.push({ timeQn: 0, name: 'Pickup' });
      cuePoints.push({ timeQn: Math.min(len, pickup * qnPerBar(s.meter)), name: s.label });
    } else {
      cuePoints.push({ timeQn: at, name: s.label });
    }
    at += len;
  });
  return { cuePoints, totalQn: at };
}

/** A stable identity of what the bundle says: the draft, tempo, grid and tracks (not the audio bytes or the time). */
export function arrangementContractHash(m: Pick<AbletonArrangementManifest, 'draftId' | 'tempoBpm' | 'tracks' | 'cuePoints' | 'totalQn'>): string {
  const canonical = JSON.stringify({
    draftId: m.draftId,
    tempoBpm: m.tempoBpm,
    totalQn: m.totalQn,
    cuePoints: m.cuePoints.map((c) => [c.timeQn, c.name]),
    tracks: m.tracks.map((t) => [t.ref, t.name, t.kind ?? 'stem', t.muted]),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/** Write the arrangement bundle. It throws when it cannot, or was cancelled; the bundle from before is then still there. */
export async function writeArrangementBundle(input: ArrangementBundleInput): Promise<ArrangementBundleResult> {
  if (input.files.length === 0) throw new Error('The arrangement has no track to send.');
  const { cuePoints, totalQn } = arrangementGrid(input);
  if (!(totalQn > 0)) throw new Error('The arrangement has no length.');
  const lengthQn = Math.max(totalQn, (input.lengthSeconds * input.tempoBpm) / 60);
  return publishBundle(input.outputDir, async (staging) => {
    await fs.mkdir(path.join(staging, 'audio'));
    const bases = assignUniqueBases(input.files.map((f) => f.label));
    const tracks: AbletonArrangementTrack[] = [];
    const clips: AbletonArrangementClip[] = [];
    for (const [i, f] of input.files.entries()) {
      const ref = sanitizeFilename(bases[i]).toLowerCase();
      const fileRel = `audio/${bases[i]}.wav`;
      input.signal?.throwIfAborted();
      await fs.copyFile(f.path, path.join(staging, 'audio', `${bases[i]}.wav`), constants.COPYFILE_FICLONE);
      const muted = f.kind !== 'stem';
      tracks.push({
        ref,
        name: f.label,
        gainDb: 0,
        muted,
        kind: f.kind,
        ...(f.kind === 'editable' ? { note: 'This layer alone before its bus: its bus effects are not on it. Muted; the panel stems sum to the mix.' } : {}),
        ...(f.kind === 'reference' ? { note: 'The arrangement mix, for reference. Muted.' } : {}),
      });
      clips.push({
        trackRef: ref,
        fileRel,
        startQn: 0,
        durationQn: lengthQn,
        looped: false,
        startMarkerQn: 0,
        endMarkerQn: lengthQn,
        loopStartQn: 0,
        loopEndQn: lengthQn,
        label: f.label,
      });
    }
    const body = { draftId: input.draftId, tempoBpm: input.tempoBpm, tracks, cuePoints, totalQn };
    const manifest: AbletonArrangementManifest = {
      schemaVersion: 1,
      kind: 'arrangement',
      source: 'local',
      sampleRate: input.sampleRate,
      generator: `${APP_DISPLAY_NAME} ${input.appVersion}`,
      exportedAt: new Date().toISOString(),
      project: input.project,
      draftId: input.draftId,
      contractHash: arrangementContractHash(body),
      tempoBpm: input.tempoBpm,
      tracks,
      clips,
      cuePoints,
      totalQn,
      warnings: [...(input.warnings ?? [])],
    };
    await fs.writeFile(path.join(staging, 'arrangement.json'), JSON.stringify(manifest, null, 2), 'utf8');
    input.signal?.throwIfAborted();
    return { outputDir: input.outputDir, manifestPath: path.join(input.outputDir, 'arrangement.json'), tracks: tracks.length, totalQn };
  });
}
