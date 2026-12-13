/**
 * S-167: the arranger rows' M / S reach every consumer of the plan as "what you hear":
 *  - the planner bakes the row's own silence into plan.muted (S-210, D-090: the ONLY mute — Compose's
 *    mute / solo are Compose's), and a kick the arranger silences never triggers a Duck;
 *  - the export plan gives a silenced layer no stem (a panel whose members are all silent none);
 *
 * S-591C: the planner case went with the removed legacy planner, the Ableton `mix.stem_muted` case with the
 * removed legacy Ableton exporter (ableton-mix-export-service).
 */
import * as path from 'path';
import { describe, it, expect } from '@jest/globals';

import type { EngineTimelinePlan } from '../../../../audio-engine/arrangement-types';
import { DEFAULT_EXPORT_OPTIONS, planExport, type ExportLabels } from '../arrangement-export-plan';

const SR = 48000;

describe('S-167: the export plan leaves out what you don\'t hear', () => {
  const track = (trackKey: string, busKey: string | null, muted: boolean): EngineTimelinePlan['tracks'][number] =>
    ({ trackKey, busKey, muted, stems: { loop: '/x.wav' }, clipGainDb: 0, faderDb: 0, pan: 0, clips: [] }) as never;
  const plan = (tracks: EngineTimelinePlan['tracks'], busKeys: string[]): EngineTimelinePlan =>
    ({ planId: 'x', sampleRate: SR, lengthFrames: 1, instances: [], tracks, buses: busKeys.map((busKey) => ({ busKey, volumeDb: 0, muted: false, fx: [] })) }) as never;
  const labels: ExportLabels = { arrangementName: 'Song', trackLabel: (k) => k.split('|')[1] ?? k, panelLabel: (id) => id };
  const opts = { ...DEFAULT_EXPORT_OPTIONS, destination: '/out', stems: true, editableStems: true, master: false };
  const now = new Date('2026-10-02T12:00:00Z');

  it('a muted unbussed layer gets no stem; a panel with every member silent none; a mixed panel keeps its stem; the Mix stays', () => {
    const p = plan(
      [
        track('s|lead', null, true), // silenced, unbussed → no stem
        track('s|vox', null, false),
        track('s|kick', 's|drum', false), // drum panel: one audible member → its stem stays
        track('s|hat', 's|drum', true),
        track('s|bass', 's|bass', true), // bass panel: all silent → no stem
        track('s|bass#t1', 's|bass', true),
      ],
      ['s|drum', 's|bass']
    );
    const out = planExport(p, opts, labels, now);
    const stems = out.files.filter((f) => f.kind === 'stem');
    expect(stems.map((f) => f.label)).toEqual(['drum', 'vox']);
    expect(stems.map((f) => path.basename(f.path))).toEqual(['01 drum.wav', '02 vox.wav']); // numbered without gaps
    const editable = out.files.filter((f) => f.kind === 'editable');
    expect(editable.map((f) => f.trackKeys)).toEqual([['s|kick']]); // the silent hat / bass get no editable stem
    expect(out.files.some((f) => f.kind === 'mix')).toBe(true);
  });

  it('nothing silenced: every stem as before (regression guard)', () => {
    const p = plan([track('s|lead', null, false), track('s|kick', 's|drum', false)], ['s|drum']);
    expect(planExport(p, opts, labels, now).files.filter((f) => f.kind === 'stem').map((f) => f.label)).toEqual(['drum', 'lead']);
  });
});
