/**
 * The export with beat-resolution regions (S-373, contract 0.12.0): the
 * format is unchanged (1.2.0). A score span keeps the bars it touches
 * (startBar = the first bar played, endBar = the first bar not played) and
 * its frames say where inside them it starts and stops; its notes stop
 * there too. arrangementHash covers the lanes' insets, so a beat-only trim
 * is a re-arrangement.
 */
import { describe, expect, it } from 'vitest';

import { jsRound } from '../../time';
import { canonicalJson } from '../canonical';
import { applyOps } from '../apply';
import { exportArrangementPayload } from '../../export';
import { exportScore, type LoopNote } from '../../exportScore';
import { lowerLiteral } from '../lower';
import { asTrackId, asVariantId } from '../types';
import { planGeometry } from '../geometry';
import { beats, beats68 } from './scenarios';

const quarters = (n: number): LoopNote[] => Array.from({ length: n }, (_, k) => ({ startTime: k, duration: 0.25, pitch: 60, velocity: 100 }));

describe('the export of beat-resolution regions', () => {
  const sc = beats();
  const fpq = (sc.sampleRate * 60) / sc.bpm;
  const frame = (beat: number) => jsRound(beat * fpq);

  it("a span ending on beat 2 of bar 4: its bars are the ones it touches, its frames exact; its notes stop there", () => {
    const score = exportScore({
      lowered: lowerLiteral(sc.doc, sc.lowerCatalog),
      catalog: sc.lowerCatalog,
      bpm: sc.bpm,
      sampleRate: sc.sampleRate,
      tracks: { t_b_lead: { role: 'lead', notes: quarters(32) } },
      notes: true,
    });
    const lead = score.layers.find((l) => l.layerId === 't_b_lead')!;
    // The chorus starts at song beat 16 (bar 5): the lead plays [16, 30).
    const [chorus] = lead.spans;
    expect([chorus.startBar, chorus.endBar, chorus.startFrame, chorus.endFrame]).toEqual([5, 9, frame(16), frame(30)]);
    const inChorus = (lead.notes ?? []).filter((n) => n[0] < frame(48)).map((n) => n[0]);
    // 14 quarter notes (the loop's beats 0–13), each where the looped source puts it (within a frame of the grid).
    expect(inChorus).toHaveLength(14);
    inChorus.forEach((f, k) => expect(Math.abs(f - frame(16 + k))).toBeLessThanOrEqual(1));
    // The copy's lead skips beats 2–3 of its bar 2: two spans, one ending and one starting inside bar 14.
    const copy = lead.spans.slice(1);
    expect(copy.map((s) => [s.startBar, s.endBar, s.startFrame, s.endFrame])).toEqual([
      [13, 15, frame(48), frame(53)],
      [14, 21, frame(55), frame(80)],
    ]);
  });

  it('arrangementHash input carries the insets only where a lane has them; a beat-only trim changes it', () => {
    const lowered = lowerLiteral(sc.doc, sc.lowerCatalog);
    const payload = exportArrangementPayload(lowered, 'h');
    const lead = payload.layers.find((l) => l.layerId === 't_b_lead')!;
    expect(lead.runs[0]).toMatchObject({ enterBar: 1, exitBar: 5, exitInsetBeats: 2 });
    expect(lead.runs[0]).not.toHaveProperty('enterInsetBeats');
    const kick = payload.layers.find((l) => l.layerId === 't_a_kick')!;
    expect(Object.keys(kick.runs[0])).not.toContain('exitInsetBeats');
    // Move the lead's end from 4.2 to 4.3: only an inset changes — and the payload with it.
    const trimmed = applyOps(sc.doc, [
      { op: 'set_layer_sub_bar', variantId: asVariantId('arr-beats:v2'), trackId: asTrackId('t_b_lead'), subBar: { play: { '4': '1110' } } },
    ]).doc!;
    const after = exportArrangementPayload(lowerLiteral(trimmed, sc.lowerCatalog), 'h');
    expect(canonicalJson(after)).not.toBe(canonicalJson(payload));
  });
});

describe('score notes sound where the audio does, exactly (S-373)', () => {
  it.each([beats, beats68].map((make) => [make().name, make] as const))('%s: every note is the frame the engine plays it at (source(t) = (sourceOffsetFrames + t − startFrame) mod N)', (_, make) => {
    const sc = make();
    const lowered = lowerLiteral(sc.doc, sc.lowerCatalog);
    const fpq = (sc.sampleRate * 60) / sc.bpm;
    const g = planGeometry(lowered, sc.lowerCatalog, { bpm: sc.bpm, sampleRate: sc.sampleRate }, { carve: 'all', frames: 'j15' });
    let checked = 0;
    for (const layer of g.layers) {
      const runs = layer.runs.filter((r) => r.kind === 'lane');
      const notes = quarters(runs[0]?.loopBeats ?? 0);
      const score = exportScore({ lowered, catalog: sc.lowerCatalog, bpm: sc.bpm, sampleRate: sc.sampleRate, tracks: { [layer.trackId as string]: { notes } }, notes: true });
      const got = (score.layers.find((l) => l.layerId === layer.trackId)?.notes ?? []).map((n) => n[0]);
      const audio: number[] = [];
      for (const run of runs) {
        const n = run.loopFrames!;
        run.passes.forEach((pass, k) => {
          for (const note of notes) {
            if (note.startTime < pass.sourceOffsetBeats - 1e-9 || note.startTime >= pass.sourceOffsetBeats + pass.lengthBeats - 1e-9) continue;
            // Pass k reads its source from the seam: the note's source frame, less the run's offset, plus k loops.
            audio.push(run.startFrame! + jsRound(note.startTime * fpq) - run.sourceOffsetFrames! + k * n);
          }
        });
      }
      expect(got).toEqual(audio.sort((a, b) => a - b));
      checked += got.length;
    }
    expect(checked).toBeGreaterThan(10);
  });
});
