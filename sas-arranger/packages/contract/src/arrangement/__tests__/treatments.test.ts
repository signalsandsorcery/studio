/**
 * User-placed treatments (Phase 6, S-063): the op rules, the lowering, and
 * the render jobs — which must reproduce the cloud compiler's treatment reads
 * exactly (fixtures/geometry/*.compiler.json and literal/treatments, from
 * compile_goldens.py): the same tool steps, and the same mix placements.
 */
import { describe, expect, it } from 'vitest';

import { jsRound } from '../../time';
import type { ArrangementContract } from '../../types';
import { applyOps } from '../apply';
import { planGeometry } from '../geometry';
import { lowerLiteral } from '../lower';
import { orderedInstances } from '../order';
import { seedDoc } from '../seed';
import {
  buildTreatmentJob,
  MAX_LANE_TREATMENTS,
  normTreatmentParams,
  treatmentArgv,
  treatmentBars,
  treatmentJobKey,
  TREATMENT_SPECS,
  TREATMENT_TYPES,
  type TreatmentJobContext,
} from '../treatments';
import { asArrangementId, type ArrangementDoc, type Op, type TrackId, type TreatmentJob, type VariantId } from '../types';
import { readJson } from './helpers';
import { CATALOG, CATALOG_FX, treatments as treatmentsScenario } from './scenarios';

interface TreatmentGolden {
  block_id: string;
  stem_ref: string;
  bar: number;
  type: string;
  steps: Array<Record<string, unknown>>;
  inputs: Array<{ source: string; offset_frames: number; gain: number; envelope?: Array<{ frame: number; gain: number }> }>;
}

interface Golden {
  fixture: string;
  bpm: number;
  sample_rate: number;
  blocks: Array<{ block_id: string; start_frame: number; length_frames: number }>;
  treatments: TreatmentGolden[];
}

const lin = (db: number): number => Number((10 ** (db / 20)).toFixed(6));

/**
 * Every treatment the compiler renders has ONE job with the compiler's steps
 * (as job-local names) and its mix inputs as clips: same source, same landing
 * frame, same envelope, the same gain once the stem's own gain (the track
 * fader, on the desktop) is applied. A treatment plays at its lane's level:
 * the compiler adds `gain_db` to the stem gain (contract 0.3.0), a job's clip
 * gains carry it. Returns how many clips it compared.
 */
function expectJobParity(label: string, golden: Golden, contract: ArrangementContract): number {
  const geometry = planGeometry(contract, contract, { bpm: golden.bpm, sampleRate: golden.sample_rate }, { carve: 'all', frames: 'compiler' });
  const jobs = geometry.treatments ?? [];
  let clips = 0;
  const matched = new Set<TreatmentJob>();
  for (const g of golden.treatments) {
    const where = `${label} ${g.block_id} ${g.stem_ref} t${g.bar} ${g.type}`;
    const job = jobs.find((j) => j.blockId === g.block_id && j.stemRef === g.stem_ref && j.bar === g.bar && j.type === g.type);
    if (g.steps.length === 0 && g.inputs.length === 0) {
      // Nothing rendered (a whole-bar gap): no job, or one with nothing in it.
      expect(job === undefined || (job.steps.length === 0 && job.clips.length === 0), where).toBe(true);
      if (job) matched.add(job);
      continue;
    }
    expect(job, where).toBeDefined();
    matched.add(job!);
    expect(job!.steps, `${where} steps`).toEqual(g.steps);
    const block = geometry.blocks[job!.blockIndex];
    const golden0 = golden.blocks[job!.blockIndex];
    // The compiler's block mix cuts inputs at the block's end; the job leaves those out.
    const inputs = g.inputs.filter((input) => input.offset_frames < golden0.length_frames);
    const stemGain = lin(contract.mix.stem_gain_db[g.stem_ref] ?? 0);
    expect(job!.clips.map((c) => c.source), `${where} sources`).toEqual(inputs.map((i) => i.source));
    job!.clips.forEach((clip, k) => {
      const offset = job!.startFrame! + clip.offsetFrames! - block.startFrame!;
      expect(offset, `${where} clip ${k} offset`).toBe(inputs[k].offset_frames);
      expect(stemGain * clip.gain, `${where} clip ${k} gain`).toBeCloseTo(inputs[k].gain, 5);
      expect(clip.envelope?.map((p) => ({ frame: p.frame + offset, gain: p.gain })), `${where} clip ${k} envelope`).toEqual(inputs[k].envelope);
      expect(clip.offsetFrames! + clip.lengthFrames!, `${where} clip ${k} in block`).toBeLessThanOrEqual(block.startFrame! + block.lengthFrames! - job!.startFrame!);
    });
    clips += inputs.length;
  }
  // Teeth: no job the compiler doesn't have.
  expect(jobs.filter((j) => !matched.has(j)), `${label} extra jobs`).toEqual([]);
  return clips;
}

describe('render jobs vs the render compiler (steps + placements, compiler frames)', () => {
  it.each([
    'loop-cycle.120bpm-48000',
    'loop-cycle.93bpm-44100',
    'rhythm-cycle.120bpm-48000',
    'rhythm-cycle.113bpm-48000',
    'kitchen-sink.127bpm-44100',
    'kitchen-sink.113bpm-48000',
  ])('%s', (name) => {
    const golden = readJson<Golden>(`geometry/${name}.compiler.json`);
    const contract = readJson<ArrangementContract>(`${golden.fixture}/contract.json`);
    const clips = expectJobParity(name, golden, { ...contract, project_bpm: golden.bpm, sample_rate: golden.sample_rate });
    expect(clips).toBeGreaterThan(name.startsWith('kitchen') ? 50 : 20);
  });

  it('kitchen-sink covers every renderable type', () => {
    const golden = readJson<Golden>('geometry/kitchen-sink.127bpm-44100.compiler.json');
    const types = new Set(golden.treatments.map((t) => t.type));
    expect(TREATMENT_TYPES.filter((t) => t !== 'loop' && !types.has(t))).toEqual([]);
  });

  it('literal/wave-edits: treatments inside enveloped and faded runs follow the run envelope exactly (S-102, J22)', () => {
    const golden = readJson<Golden>('literal/wave-edits/compiler.json');
    const contract = readJson<ArrangementContract>('literal/wave-edits/contract.json');
    expect(golden.treatments.map((t) => `${t.stem_ref} ${t.type}`).sort()).toEqual(['t_a_bass hp_sweep', 't_a_bass stutter', 't_a_pad stutter']);
    expect(expectJobParity('literal/wave-edits', golden, contract)).toBeGreaterThan(8);
  });

  it('literal/treatments: the lowered user placements render exactly as the cloud renders them', () => {
    const golden = readJson<Golden>('literal/treatments/compiler.json');
    const contract = readJson<ArrangementContract>('literal/treatments/contract.json');
    expect(golden.treatments).toHaveLength(22);
    expect(expectJobParity('literal/treatments', golden, contract)).toBeGreaterThan(40);
  });
});

describe('render jobs on the desktop (J15 frames, from the catalog)', () => {
  const scenario = treatmentsScenario();
  const lowered = lowerLiteral(scenario.doc, scenario.lowerCatalog);
  const tempo = { bpm: scenario.bpm, sampleRate: scenario.sampleRate };
  const geometry = planGeometry(lowered, scenario.lowerCatalog, tempo, { carve: 'all' });
  const jobs = geometry.treatments!;
  const fpb = (scenario.sampleRate * 60) / scenario.bpm;

  it('one job per sounding treatment (not the bar loops: those are loop runs), on the right track', () => {
    expect(jobs).toHaveLength(22);
    expect(jobs.every((j) => j.trackId === j.stemRef && j.sceneId !== undefined)).toBe(true);
    const loops = geometry.layers.find((l) => l.stemRef === 't_b_chords')!.runs.filter((r) => r.kind === 'loop');
    expect(loops).toHaveLength(4); // two repeats × the chorus and its linked copy
  });

  it('lands on the absolute grid: startFrame = jsRound(startBeat × fpb)', () => {
    for (const job of jobs) expect(job.startFrame).toBe(jsRound(job.startBeat * fpb));
  });

  it('the riser resolves exactly on the chorus downbeat; a treatment plays at its lane\'s level', () => {
    const riser = jobs.find((j) => j.type === 'asset_riser')!;
    const chorus = geometry.blocks[1];
    expect(riser.startBeat + riser.lengthBeats).toBe(chorus.startBeat);
    expect(riser).toMatchObject({ mode: 'add', bar: 8, bars: 1, lengthBeats: 6 });
    expect(riser.clips[0]).toMatchObject({ fadeInFrames: jsRound(0.005 * scenario.sampleRate) });
    expect(riser.clips[0].fadeOutFrames).toBeUndefined();
    // The verse bass is at −2 dB: its reverse and gap clips carry it.
    const reversed = jobs.find((j) => j.type === 'reverse_bar' && j.stemRef === 't_a_bass')!;
    expect(reversed.clips.map((c) => c.gain)).toEqual([0.794328]);
    expect(jobs.find((j) => j.type === 'gap' && j.stemRef === 't_a_bass')!.clips.map((c) => c.gain)).toEqual([0.794328]);
    expect(jobs.find((j) => j.type === 'reverse_bar' && j.stemRef === 't_c_bell')!.clips.map((c) => c.gain)).toEqual([1]);
  });

  it('replacing treatments carve their lane; adding ones leave it alone', () => {
    const bass = geometry.layers.find((l) => l.stemRef === 't_a_bass')!.runs.filter((r) => r.blockIndex === 0);
    // The verse bass (8 bars) plays around bar 4 (reversed) and bar 8 (gapped).
    expect(bass.map((r) => [r.startBeat, r.lengthBeats])).toEqual([
      [0, 12],
      [16, 12],
    ]);
    const sweep = jobs.find((j) => j.type === 'hp_sweep')!;
    expect(sweep).toMatchObject({ mode: 'replace', bar: 3, bars: 4 });
    // Across the pad's 4-bar loop seam: two in-phase pieces, joined, then swept.
    expect(sweep.steps.map((s) => s.op)).toEqual(['trim-range', 'trim-range', 'concat', 'filter-sweep']);
    const crash = jobs.find((j) => j.type === 'crash_wash')!;
    expect(crash).toMatchObject({ mode: 'add', bars: 1 });
    expect(crash.clips.map((c) => c.gain)).toEqual([1, 0.55, 0.3025, 0.166375, 0.091506]);
  });

  it('the same treatment in a linked copy shares its renders (same key), a whole-bar gap renders nothing', () => {
    const rolls = jobs.filter((j) => j.type === 'fill_roll16');
    expect(rolls).toHaveLength(2);
    expect(rolls[0].key).toBe(rolls[1].key);
    expect(rolls[0].startFrame).not.toBe(rolls[1].startFrame);
    const silent = jobs.find((j) => j.type === 'gap' && j.stemRef === 't_a_kick')!;
    expect(silent).toMatchObject({ steps: [], clips: [], lengthBeats: 0, lengthFrames: 0 });
    expect(new Set(jobs.map((j) => j.key)).size).toBeLessThan(jobs.length);
  });

  it('without carve all: no jobs, the treatments stay render-only (the Ableton clip plan)', () => {
    const plain = planGeometry(lowered, scenario.lowerCatalog, tempo);
    expect(plain.treatments).toBeUndefined();
    expect(plain.renderedOnly.filter((r) => r.kind !== 'loop')).toHaveLength(22);
  });

  it('the job key is canonical JSON of the job version and the steps', () => {
    const job = jobs[0];
    expect(job.key).toBe(treatmentJobKey(job.steps));
    expect(JSON.parse(job.key)).toEqual({ steps: job.steps, v: 1 });
  });
});

describe('treatmentArgv: the worker render.py invocations', () => {
  const path = (name: string) => (name === 'stem' ? '/stems/kick.wav' : `/cache/abc/${name}.wav`);
  it('maps every step to its sas-audio-tool arguments', () => {
    expect(treatmentArgv({ op: 'trim-range', input: 'stem', output: 'out', bpm: 113, start_beat: 12, duration_beats: 4, reverse: true }, path)).toEqual([
      'trim-range', '--input', '/stems/kick.wav', '--output', '/cache/abc/out.wav', '--bpm', '113', '--start-beat', '12', '--duration-beats', '4', '--reverse',
    ]);
    expect(treatmentArgv({ op: 'concat', inputs: ['p0', 'p1'], output: 'src' }, path)).toEqual([
      'concat', '--input', '/cache/abc/p0.wav', '--input', '/cache/abc/p1.wav', '--output', '/cache/abc/src.wav',
    ]);
    expect(treatmentArgv({ op: 'filter-sweep', input: 'src', output: 'out', type: 'lowpass', start_hz: 16000, end_hz: 500, curve: 'weird' }, path)).toEqual([
      'filter-sweep', '--input', '/cache/abc/src.wav', '--output', '/cache/abc/out.wav', '--type', 'lowpass', '--start-hz', '16000', '--end-hz', '500', '--curve', 'exp',
    ]);
    expect(treatmentArgv({ op: 'tape-stop', input: 'src', output: 'out', span_seconds: 0.530973, curve: 'exp' }, path)).toEqual([
      'tape-stop', '--input', '/cache/abc/src.wav', '--output', '/cache/abc/out.wav', '--direction', 'stop', '--span-seconds', '0.530973', '--curve', 'exp',
    ]);
    expect(treatmentArgv({ op: 'reverb', input: 'hit', output: 'out', room_size: 0.85, damping: 0.35, wet_level: 0.6 }, path)).toEqual([
      'reverb', '--input', '/cache/abc/hit.wav', '--output', '/cache/abc/out.wav', '--room-size', '0.85', '--damping', '0.35', '--wet-level', '0.6',
    ]);
  });
});

// ---------------------------------------------------------------------------
// The op rules
// ---------------------------------------------------------------------------

const base = (): { doc: ArrangementDoc; v: VariantId } => {
  const doc = seedDoc(CATALOG, ['sc_a'] as never, { arrangementId: asArrangementId('arr'), projectId: 'p' });
  return { doc, v: orderedInstances(doc)[0].variantId };
};
const set = (v: VariantId, trackId: string, treatment: Record<string, unknown>): Op =>
  ({ op: 'set_treatment', variantId: v, trackId: trackId as TrackId, treatment } as unknown as Op);

describe('set_treatment / clear_treatment', () => {
  it('places, edits in place (same id), moves and clears — each with its exact inverse', () => {
    const { doc, v } = base();
    const placed = applyOps(doc, [set(v, 't_a_kick', { id: 'x', type: 'stutter', bar: 2, params: { repeats: 4 } })]);
    expect(placed.dropped).toEqual([]);
    expect(placed.doc!.variants[v].layers['t_a_kick' as TrackId]).toEqual({ treatments: [{ id: 'x', type: 'stutter', bar: 2, params: { repeats: 4 } }] });
    const moved = applyOps(placed.doc, [set(v, 't_a_kick', { id: 'x', type: 'stutter', bar: 3 })]);
    expect(moved.doc!.variants[v].layers['t_a_kick' as TrackId]!.treatments).toEqual([{ id: 'x', type: 'stutter', bar: 3 }]);
    expect(applyOps(moved.doc, moved.inverse).doc).toEqual(placed.doc);
    const cleared = applyOps(moved.doc, [{ op: 'clear_treatment', variantId: v, trackId: 't_a_kick' as TrackId, treatmentId: 'x' }]);
    expect(cleared.doc!.variants[v].layers['t_a_kick' as TrackId]).toBeUndefined();
    expect(applyOps(cleared.doc, cleared.inverse).doc).toEqual(moved.doc);
    expect(applyOps(placed.doc, placed.inverse).doc).toEqual(doc);
  });

  it('drops unknown types and params, out-of-range values, and non-whole bars as invalid', () => {
    const { doc, v } = base();
    const bad = [
      { id: 'a', type: 'laser', bar: 1 },
      { id: 'b', type: 'stutter', bar: 1, params: { repeats: 40 } },
      { id: 'c', type: 'stutter', bar: 1, params: { repeats: 2.5 } },
      { id: 'd', type: 'gap', bar: 1, params: { beats: 0 } },
      { id: 'e', type: 'fill_roll8', bar: 1, params: { speed: 2 } },
      { id: 'f', type: 'hp_sweep', bar: 1, params: { curve: 'log' } },
      { id: 'g', type: 'reverse_bar', bar: 0 },
      { id: 'h', type: 'asset_hit', bar: 1, params: { gain_db: 30 } },
    ];
    const result = applyOps(doc, bad.map((t) => set(v, 't_a_kick', t)));
    expect(result.dropped.map((d) => [d.reason, d.detail])).toEqual([
      ['invalid', 'unknown treatment type "laser"'],
      ['invalid', 'stutter.repeats must be in [2, 16]'],
      ['invalid', 'stutter.repeats must be a whole number'],
      ['invalid', 'gap.beats must be in (0, 16]'],
      ['invalid', 'fill_roll8 has no param speed'],
      ['invalid', 'hp_sweep.curve must be one of exp, linear'],
      ['invalid', 'treatment bar must be a whole bar number ≥ 1'],
      ['invalid', 'asset_hit.gain_db must be in [-24, 24]'],
    ]);
    expect(result.doc).toEqual(doc);
  });

  it('replacing treatments on one lane never overlap; adding ones may share a bar', () => {
    const { doc, v } = base();
    const r = applyOps(doc, [
      set(v, 't_a_kick', { id: 's', type: 'hp_sweep', bar: 1, params: { bars: 3 } }),
      set(v, 't_a_kick', { id: 'f', type: 'fill_roll8', bar: 3 }), // inside the sweep
      set(v, 't_a_kick', { id: 'c', type: 'crash_wash', bar: 2 }), // adds: fine
      set(v, 't_a_kick', { id: 'g', type: 'gap', bar: 4 }),
      set(v, 't_a_bass', { id: 'f', type: 'fill_roll8', bar: 3 }), // another lane: fine
    ]);
    expect(r.dropped.map((d) => [d.index, d.detail])).toEqual([[1, 'treatment f (fill_roll8) overlaps s (hp_sweep)']]);
    expect(r.doc!.variants[v].layers['t_a_kick' as TrackId]!.treatments!.map((t) => t.id)).toEqual(['s', 'c', 'g']);
  });

  it(`holds at most ${MAX_LANE_TREATMENTS} treatments per lane (the gateway's cap)`, () => {
    const { doc, v } = base();
    const ops = Array.from({ length: MAX_LANE_TREATMENTS + 1 }, (_, k) => set(v, 't_a_kick', { id: `c${k}`, type: 'crash_wash', bar: 1 + (k % 4) }));
    const r = applyOps(doc, ops);
    expect(r.dropped.map((d) => [d.index, d.detail])).toEqual([[MAX_LANE_TREATMENTS, `at most ${MAX_LANE_TREATMENTS} treatments on one lane`]]);
  });

  it('put_layer and a restored variant are held to the same rules', () => {
    const { doc, v } = base();
    const lane = { treatments: [{ id: 'a', type: 'gap', bar: 1 }, { id: 'b', type: 'stutter', bar: 1 }] };
    const r = applyOps(doc, [{ op: 'put_layer', variantId: v, trackId: 't_a_kick' as TrackId, lane } as unknown as Op]);
    expect(r.dropped[0]?.detail).toBe('treatment b (stutter) overlaps a (gap)');
  });

  it('a resize keeps treatments past the end (they come back when it grows); lowering defers them', () => {
    const { doc, v } = base();
    const r = applyOps(doc, [set(v, 't_a_kick', { id: 'x', type: 'fill_roll8', bar: 4 }), { op: 'set_variant_length', variantId: v, lengthBars: 2 }]);
    expect(r.doc!.variants[v].layers['t_a_kick' as TrackId]!.treatments).toHaveLength(1);
    const lowered = lowerLiteral(r.doc!, CATALOG);
    expect(lowered.blocks[0].treatments).toBeUndefined();
    expect(lowered.deferred).toEqual([{ instanceId: 'arr:i1', trackId: 't_a_kick', treatmentId: 'x', type: 'fill_roll8', reason: 'past_end' }]);
    const grown = lowerLiteral(applyOps(r.doc, [{ op: 'set_variant_length', variantId: v, lengthBars: 4 }]).doc!, CATALOG);
    expect(grown.blocks[0].treatments).toEqual([{ stem_ref: 't_a_kick', bar: 4, type: 'fill_roll8' }]);
  });

  it('a missing scene defers its treatments, and a treatment-only layer still gets a stem_ref', () => {
    const doc = seedDoc(CATALOG_FX, ['sc_a', 'sc_b'] as never, { arrangementId: asArrangementId('arr'), projectId: 'p' });
    const [a, b] = orderedInstances(doc).map((i) => i.variantId);
    const edited = applyOps(doc, [
      set(a, 't_b_riser', { id: 'r', type: 'asset_riser', bar: 4 }),
      set(b, 't_b_kick', { id: 'k', type: 'fill_roll8', bar: 8 }),
    ], { catalog: CATALOG_FX }).doc!;
    const lowered = lowerLiteral(edited, CATALOG_FX);
    expect(lowered.blocks[0].treatments).toEqual([{ stem_ref: 't_b_riser', bar: 4, type: 'asset_riser' }]);
    expect(lowered.stems.t_b_riser).toEqual({ trackId: 't_b_riser', sceneId: 'sc_b', loopBars: 8, meter: '4/4' });
    const noChorus = { scenes: CATALOG_FX.scenes.filter((s) => s.id !== 'sc_b'), tracks: CATALOG_FX.tracks };
    // Instance order, then track id: the verse's riser, then the chorus kick.
    expect(lowerLiteral(edited, noChorus).deferred.map((d) => [d.instanceId, d.trackId, d.treatmentId, d.reason])).toEqual([
      ['arr:i1', 't_b_riser', 'r', 'missing_scene'],
      ['arr:i2', 't_b_kick', 'k', 'missing_scene'],
    ]);
    // Within one instance: by track id, then the lane's (bar, id) order.
    const more = applyOps(edited, [
      set(a, 't_a_bass', { id: 'z', type: 'fill_roll8', bar: 4 }),
      set(a, 't_a_bass', { id: 'y', type: 'gap', bar: 2 }),
    ], { catalog: CATALOG_FX }).doc!;
    expect(lowerLiteral(more, { scenes: [], tracks: CATALOG_FX.tracks }).deferred.map((d) => d.treatmentId)).toEqual(['y', 'z', 'r', 'k']);
  });
});

describe('the type table', () => {
  it("every type's defaults validate, and every param's range admits its default", () => {
    for (const type of TREATMENT_TYPES) {
      const spec = TREATMENT_SPECS[type];
      const defaults = Object.fromEntries(
        Object.entries(spec.params)
          .filter(([, p]) => p.default !== undefined)
          .map(([k, p]) => [k, p.default!])
      );
      expect(() => normTreatmentParams(type, defaults), type).not.toThrow();
    }
  });

  it('treatmentBars: sweeps and loops cover a range, everything else its bar', () => {
    expect(treatmentBars({ type: 'lp_sweep', bar: 3, params: { bars: 4 } })).toEqual({ startBar: 3, endBar: 6 });
    expect(treatmentBars({ type: 'loop', bar: 5, params: { window_bars: 2 } })).toEqual({ startBar: 5, endBar: 6 });
    expect(treatmentBars({ type: 'asset_riser', bar: 8 })).toEqual({ startBar: 8, endBar: 8 });
  });

  it('buildTreatmentJob: nothing for bar loops, unknown types, or layer types on a blend', () => {
    const ctx: TreatmentJobContext = { blockId: 'b', blockIndex: 0, blockKind: 'section', blockStartBeat: 0, lengthBars: 4, qpb: 4, stemBars: 4, bpm: 120 };
    expect(buildTreatmentJob({ stem_ref: 's', bar: 1, type: 'loop' }, ctx)).toBeNull();
    expect(buildTreatmentJob({ stem_ref: 's', bar: 1, type: 'laser' }, ctx)).toBeNull();
    expect(buildTreatmentJob({ stem_ref: 's', bar: 1, type: 'fill_roll8' }, { ...ctx, blockKind: 'blend' })).toBeNull();
    const hit = buildTreatmentJob({ stem_ref: 's', bar: 4, type: 'asset_hit' }, ctx)!;
    // Clamped to the block: 4 beats left of the default 8.
    expect(hit).toMatchObject({ startBeat: 12, lengthBeats: 4, steps: [{ op: 'trim-range', start_beat: 0, duration_beats: 4 }] });
  });
});
