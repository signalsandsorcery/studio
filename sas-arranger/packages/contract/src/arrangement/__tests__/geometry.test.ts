/**
 * planGeometry (J9, J14, J15): frame-exact against the render compiler's own
 * plans (fixtures/geometry/*.compiler.json, from compile_goldens.py) and the
 * Ableton clip plans (fixtures/{loop-cycle,rhythm-cycle}/clips.json), plus the
 * desktop frame convention and run edges over every literal scenario.
 */
import { describe, expect, it } from 'vitest';

import { jsRound, qnPerBar } from '../../time';
import type { ArrangementContract, ContractBlock } from '../../types';
import { equalPowerFade, frameAtBeat, planGeometry } from '../geometry';
import { lowerLiteral } from '../lower';
import { wrapPhase } from '../phase';
import type { ArrangementGeometry, GeometryRun } from '../types';
import { readJson } from './helpers';
import { CATALOG, guestRun, paint, SCENARIOS } from './scenarios';

const round6 = (x: number): number => Number(x.toFixed(6));

interface Clip {
  trackRef: string;
  startQn: number;
  durationQn: number;
  looped: boolean;
  startMarkerQn: number;
  endMarkerQn: number;
  loopStartQn: number;
  loopEndQn: number;
}

/** A geometry run as the Ableton clip it stands for (planArrangementClips' shape). */
function asClip(stemRef: string, run: GeometryRun): Clip {
  const looped = (run.kind === 'lane' || run.kind === 'blend') && run.sourceOffsetBeats + run.lengthBeats > run.loopBeats + 1e-9;
  return {
    trackRef: stemRef,
    startQn: run.startBeat,
    durationQn: run.lengthBeats,
    looped,
    startMarkerQn: run.sourceOffsetBeats,
    endMarkerQn: looped ? run.loopBeats : run.sourceOffsetBeats + run.lengthBeats,
    loopStartQn: 0,
    loopEndQn: run.loopBeats,
  };
}

const byClip = (a: Clip, b: Clip): number =>
  a.trackRef.localeCompare(b.trackRef) || a.startQn - b.startQn || a.durationQn - b.durationQn;

describe('planGeometry vs the Ableton clip plans (clips.json)', () => {
  it.each(['loop-cycle', 'rhythm-cycle'])('%s: every clip, qn-exact and frame-exact', (fixture) => {
    const contract = readJson<ArrangementContract>(`${fixture}/contract.json`);
    const plan = readJson<{ clips: Array<Clip & { label: string; fileRel: string }> }>(`${fixture}/clips.json`);
    const geometry = planGeometry(contract, contract, { bpm: contract.project_bpm, sampleRate: contract.sample_rate });
    const ours = geometry.layers.flatMap((layer) => layer.runs.map((run) => asClip(layer.stemRef, run))).sort(byClip);
    const theirs = plan.clips
      .filter((clip) => clip.trackRef !== 'master')
      .map(({ label: _l, fileRel: _f, ...clip }) => clip)
      .sort(byClip);
    expect(ours).toEqual(theirs);
    const fpq = (contract.sample_rate * 60) / contract.project_bpm;
    for (const layer of geometry.layers) {
      for (const run of layer.runs) expect(run.startFrame).toBe(jsRound(run.startBeat * fpq));
    }
  });
});

interface CompilerInput {
  kind: 'lane' | 'loop' | 'blend' | 'fill' | 'treatment';
  stem_ref: string | null;
  start_beat: number | null;
  duration_beats: number | null;
  offset_frames: number;
  gain: number;
  envelope?: Array<{ frame: number; gain: number }>;
}

interface CompilerGolden {
  fixture: string;
  bpm: number;
  sample_rate: number;
  total_frames: number;
  blocks: Array<{ block_id: string; start_frame: number; length_frames: number; inputs: CompilerInput[] }>;
}

/**
 * Compare a plan made under the 'compiler' convention with the compiler's own
 * plan: every read (what, from where, for how long, landing where, how loud)
 * and every envelope breakpoint, block by block. Returns how much it compared.
 */
function expectCompilerParity(
  label: string,
  golden: CompilerGolden,
  contract: ArrangementContract
): { reads: number; points: number } {
  const geometry = planGeometry(contract, contract, { bpm: golden.bpm, sampleRate: golden.sample_rate }, { carve: 'all', frames: 'compiler' });
  expect(geometry.totalFrames).toBe(golden.total_frames);
  // The compiler renders a contract's pickup block (S-385) as its first block; the geometry lists it apart, as block −1.
  const laid = geometry.pickup ? [geometry.pickup, ...geometry.blocks] : geometry.blocks;
  const shift = geometry.pickup ? 1 : 0;
  expect(laid.map((b) => [b.blockId, b.startFrame, b.lengthFrames])).toEqual(
    golden.blocks.map((b) => [b.block_id, b.start_frame, b.length_frames])
  );
  let reads = 0;
  let points = 0;
  for (const [index, block] of golden.blocks.entries()) {
    const start = laid[index].startFrame!;
    const runs = geometry.layers.flatMap((layer) =>
      layer.runs.filter((run) => run.blockIndex === index - shift).map((run) => ({ ref: layer.stemRef, run }))
    );
    const byRead = (a: { ref: string; offset: number; kind: string }, b: { ref: string; offset: number; kind: string }) =>
      a.ref.localeCompare(b.ref) || a.offset - b.offset || a.kind.localeCompare(b.kind);
    const ours = runs
      .flatMap(({ ref, run }) =>
        run.passes.map((pass) => ({
          kind: run.kind,
          ref,
          offset: pass.startFrame! - start,
          from: round6(pass.sourceOffsetBeats),
          beats: round6(pass.lengthBeats),
          gain: round6(round6(10 ** (((contract.mix.stem_gain_db[ref] ?? 0) + run.gainDb) / 20)) * (run.crescendo ?? 1)),
        }))
      )
      .sort(byRead);
    // A whole-loop read plays the stem file untrimmed: its length is the stem's own loop.
    const stemBeats = (ref: string): number => {
      const stem = contract.stem_refs[ref];
      return stem.bars * (stem.time_signature ? qnPerBar(stem.time_signature) : qnPerBar(laid[index].meter));
    };
    const theirs = block.inputs
      .filter((input) => input.kind !== 'treatment')
      .map((input) => ({
        kind: input.kind,
        ref: input.stem_ref!,
        offset: input.offset_frames,
        from: input.start_beat!,
        beats: input.duration_beats ?? round6(stemBeats(input.stem_ref!)),
        gain: round6(input.gain),
      }))
      .sort(byRead);
    expect(ours, `${label} ${block.block_id}`).toEqual(theirs);
    reads += theirs.length;

    // Envelopes: the union of breakpoints per stem and kind (the compiler
    // hangs a fade on the reads it touches; here it is one curve per run).
    const key = (kind: string, ref: string) => `${kind} ${ref}`;
    const ourEnv = new Map<string, string[]>();
    for (const { ref, run } of runs) {
      for (const pt of run.envelope ?? []) {
        const list = ourEnv.get(key(run.kind, ref)) ?? [];
        list.push(`${pt.frame! - start}:${pt.gain}`);
        ourEnv.set(key(run.kind, ref), list);
      }
    }
    const theirEnv = new Map<string, string[]>();
    for (const input of block.inputs) {
      if (input.kind === 'treatment') continue;
      for (const pt of input.envelope ?? []) {
        const list = theirEnv.get(key(input.kind, input.stem_ref!)) ?? [];
        list.push(`${pt.frame}:${pt.gain}`);
        theirEnv.set(key(input.kind, input.stem_ref!), list);
      }
    }
    const norm = (m: Map<string, string[]>) =>
      Object.fromEntries([...m].map(([k, v]) => [k, [...new Set(v)].sort()]).sort(([a], [b]) => String(a).localeCompare(String(b))));
    expect(norm(ourEnv), `${label} ${block.block_id} envelopes`).toEqual(norm(theirEnv));
    points += [...theirEnv.values()].reduce((n, list) => n + new Set(list).size, 0);
  }
  // Proof the comparison had teeth: every non-treatment compiler input was matched.
  expect(reads).toBe(golden.blocks.flatMap((b) => b.inputs).filter((i) => i.kind !== 'treatment').length);
  return { reads, points };
}

const GOLDENS = [
  'loop-cycle.120bpm-48000',
  'loop-cycle.93bpm-44100',
  'rhythm-cycle.120bpm-48000',
  'rhythm-cycle.113bpm-48000',
  // sas-gateway's kitchen-sink input: every treatment carving its lane, 6/8 + 7/8 blocks, a blend.
  'kitchen-sink.127bpm-44100',
  'kitchen-sink.113bpm-48000',
  // S-078: offset-free fades across loop passes (4/4 and 3/4), a blend's wrapped stutter slice.
  's078-edges.120bpm-48000',
  's078-edges.113bpm-44100',
];

describe("planGeometry vs the render compiler ('compiler' frames, carve 'all')", () => {
  it.each(GOLDENS)('%s: every read, landing frame, gain and envelope point', (name) => {
    const golden = readJson<CompilerGolden>(`geometry/${name}.compiler.json`);
    const contract = readJson<ArrangementContract>(`${golden.fixture}/contract.json`);
    const { reads, points } = expectCompilerParity(name, golden, { ...contract, project_bpm: golden.bpm, sample_rate: golden.sample_rate });
    const floor = golden.fixture === 'kitchen-sink' ? 20 : golden.fixture === 's078-edges' ? 15 : 40;
    expect(reads).toBeGreaterThan(floor);
    expect(points).toBeGreaterThan(floor);
  });

  // The literal fixtures carry source_offset_beats, lane gain_db and each stem's
  // own meter; their compiler.json comes from the S-056 compiler (see
  // fixtures/geometry/compile_goldens.py --literal).
  it.each(SCENARIOS.map((make) => make().name))('literal/%s: the offset path matches the compiler read for read', (name) => {
    const golden = readJson<CompilerGolden>(`literal/${name}/compiler.json`);
    const contract = readJson<ArrangementContract>(`literal/${name}/contract.json`);
    const { reads } = expectCompilerParity(name, golden, contract);
    expect(reads).toBeGreaterThanOrEqual(4); // proof it compared (literal/span is the smallest: 4 reads)
  });
});

/** Every J15 rule, on one plan. */
function expectJ15(geometry: ArrangementGeometry): void {
  const fpb = (geometry.sampleRate! * 60) / geometry.bpm;
  const frame = (beat: number) => jsRound(beat * fpb);
  expect(geometry.frameConvention).toBe('j15');
  expect(geometry.totalFrames).toBe(frame(geometry.totalBeats));
  for (const block of geometry.blocks) {
    expect(block.startFrame).toBe(frame(block.startBeat));
    expect(block.startFrame! + block.lengthFrames!).toBe(frame(block.startBeat + block.lengthBeats));
  }
  for (const layer of geometry.layers) {
    let previous: GeometryRun | undefined;
    for (const run of layer.runs) {
      const n = jsRound(run.loopBeats * fpb);
      expect(run.startFrame).toBe(frame(run.startBeat));
      // On the grid — except a run that stops (not 'continue') where its loop ends a frame before
      // the grid: it ends with its loop (S-168), its last pass exactly reaching the loop's end.
      const grid = frame(run.startBeat + run.lengthBeats);
      if (run.endFrame !== grid) {
        expect([run.exit !== 'continue', run.endFrame]).toEqual([true, grid - 1]);
        const last = run.passes[run.passes.length - 1];
        expect((run.passes.length === 1 ? run.sourceOffsetFrames! : 0) + last.lengthFrames!).toBe(n);
      }
      expect(run.loopFrames).toBe(n);
      expect(run.sourceOffsetFrames).toBeGreaterThanOrEqual(0);
      expect(run.sourceOffsetFrames).toBeLessThan(n);
      const chained = run.continues && run.sourceOffsetBeats !== 0 && previous?.loopFrames === n;
      expect(run.sourceOffsetFrames).toBe(
        chained
          ? (previous!.sourceOffsetFrames! + previous!.endFrame! - previous!.startFrame!) % n
          : ((jsRound(run.sourceOffsetBeats * fpb) % n) + n) % n
      );
      // The passes tile the run, splitting it at the looped source's seams.
      let cursor = run.startFrame!;
      run.passes.forEach((pass, k) => {
        expect(pass.startFrame).toBe(k === 0 ? run.startFrame : Math.min(run.startFrame! - run.sourceOffsetFrames! + k * n, run.endFrame!));
        expect(pass.startFrame).toBe(cursor);
        cursor += pass.lengthFrames!;
      });
      expect(cursor).toBe(run.endFrame);
      for (const pt of run.envelope ?? []) expect(pt.frame).toBe(frame(pt.beat));
      previous = run;
    }
  }
}

/** Every J14 rule (lane runs), on one plan. */
function expectJ14(geometry: ArrangementGeometry): void {
  for (const layer of geometry.layers) {
    const lanes = layer.runs.filter((run) => run.kind === 'lane');
    lanes.forEach((run, k) => {
      const previous = lanes[k - 1];
      if (run.continues) {
        expect(run.entry).toBe('cyclic');
        expect(previous.exit).toBe('continue');
        expect(previous.startBeat + previous.lengthBeats).toBe(run.startBeat);
        expect(run.coldEndBeat).toBeUndefined();
      } else {
        expect(run.entry).toBe('cold');
        expect(run.coldEndBeat).toBe(run.startBeat + Math.min(run.lengthBeats, run.loopBeats - run.sourceOffsetBeats));
        expect(run.coldEndFrame).toBe(Math.min(run.startFrame! - run.sourceOffsetFrames! + run.loopFrames!, run.endFrame!));
      }
      if (lanes[k + 1]?.continues) expect(run.exit).toBe('continue');
      else expect(run.exit).toBe(wrapPhase(run.sourceOffsetBeats + run.lengthBeats, run.loopBeats) === 0 ? 'tail' : 'cut');
    });
  }
}

describe('J15 frames and J14 run edges on the literal scenarios', () => {
  it.each(SCENARIOS.map((make) => [make().name, make] as const))('%s', (_, make) => {
    const scenario = make();
    const geometry = planGeometry(lowerLiteral(scenario.doc, scenario.lowerCatalog), scenario.lowerCatalog, {
      bpm: scenario.bpm,
      sampleRate: scenario.sampleRate,
    });
    expectJ15(geometry);
    expectJ14(geometry);
  });

  it('113 BPM / 48 kHz: one 36-pass run drifts ≤ ½ frame per pass against the grid; many blocks re-anchor', () => {
    const one = SCENARIOS.find((make) => make().name === 'long-113-one')!();
    const geometry = planGeometry(lowerLiteral(one.doc, one.catalog), one.catalog, { bpm: 113, sampleRate: 48000 });
    const fpb = (48000 * 60) / 113;
    const kick = geometry.layers.find((l) => l.stemRef === 't_kick')!.runs;
    expect(kick).toHaveLength(1);
    expect(kick[0].passes).toHaveLength(36);
    expect(kick[0].loopFrames).toBe(407788); // jsRound(16 × 25486.7257…)
    const drift = kick[0].passes.map((p, k) => p.startFrame! - jsRound(16 * k * fpb));
    drift.forEach((d, k) => expect(Math.abs(d)).toBeLessThanOrEqual(0.5 * k + 0.5));
    expect(Math.max(...drift.map(Math.abs))).toBe(14);
    expect(geometry.totalFrames).toBe(14680354); // 576 beats ≈ 5:05.84

    const many = SCENARIOS.find((make) => make().name === 'long-113-many')!();
    const g2 = planGeometry(lowerLiteral(many.doc, many.catalog), many.catalog, { bpm: 113, sampleRate: 48000 });
    const kicks = g2.layers.find((l) => l.stemRef === 't_kick')!.runs;
    expect(kicks).toHaveLength(36);
    // Home lanes re-anchor on the absolute grid at every instance: no drift builds up.
    kicks.forEach((run, k) => expect(run.startFrame).toBe(jsRound(16 * k * fpb)));
    expect(kicks.every((run) => run.sourceOffsetFrames === 0)).toBe(true);
    // The 3-bar shaker guest: ONE musical run across 36 blocks, chained mid-loop.
    const shaker = g2.layers.find((l) => l.stemRef === 't_shaker')!.runs;
    expect(shaker.map((r) => r.entry)).toEqual(['cold', ...new Array(35).fill('cyclic')]);
    expect(shaker[35].exit).toBe('tail'); // 576 beats = 48 whole 12-beat loops: it ends on a seam
    expect(shaker.slice(0, 35).every((r) => r.exit === 'continue')).toBe(true);
  });
});

describe('planGeometry details', () => {
  it('a fade that crosses a loop wrap is one curve over the run (offset lanes spread fades)', () => {
    const geometry = planGeometry(lowerLiteral(paint().doc, CATALOG), CATALOG, { bpm: 120 });
    const bass = geometry.layers.find((l) => l.stemRef === 't_a_bass')!.runs[0];
    expect(bass.passes.map((p) => [p.startBeat, p.lengthBeats, p.sourceOffsetBeats])).toEqual([
      [8, 8, 8],
      [16, 16, 0],
    ]);
    const env = bass.envelope!;
    expect(env).toHaveLength(17);
    expect(env[0]).toEqual({ beat: 8, gain: 0 });
    expect(env[16]).toEqual({ beat: 20, gain: 1 }); // 12 beats: past the wrap at beat 16
    expect(env.filter((p) => p.beat > 16).length).toBeGreaterThan(0);
  });

  it('S-078: an offset-free fade runs across its loop passes, exactly as with an offset (the J13 clamp is gone)', () => {
    const blocks: ContractBlock[] = [
      {
        block_id: 'b1', kind: 'section', scene_id: 's', length_bars: 8, time_signature: '4/4',
        lanes: [{ stem_ref: 'x', enter_bar: 3, fade_in_beats: 12 }],
      },
    ];
    const stems = { stem_refs: { x: { content_hash: 'h', scene_id: 's', track_id: 't', role: null, family: null, bars: 4 } } };
    const legacy = planGeometry({ blocks }, stems, { bpm: 120 }).layers[0].runs[0];
    // Bars 3-4 are the first read (ending at beat 16); the fade carries on into the next pass.
    expect(legacy.passes.map((p) => [p.startBeat, p.lengthBeats])).toEqual([
      [8, 8],
      [16, 16],
    ]);
    expect(legacy.envelope!.at(-1)).toEqual({ beat: 20, gain: 1 });
    const offset = planGeometry(
      { blocks: [{ ...blocks[0], lanes: [{ stem_ref: 'x', enter_bar: 3, fade_in_beats: 12, source_offset_beats: 8 }] }] as ContractBlock[] },
      stems,
      { bpm: 120 }
    ).layers[0].runs[0];
    expect(offset.passes).toEqual(legacy.passes); // same reads: the offset equals the implicit anchor
    expect(offset.envelope).toEqual(legacy.envelope); // and now the same fade
    // A fade longer than the span is clamped to the span only.
    const long = planGeometry(
      { blocks: [{ ...blocks[0], lanes: [{ stem_ref: 'x', enter_bar: 7, fade_out_beats: 40 }] }] as ContractBlock[] },
      stems,
      { bpm: 120 }
    ).layers[0].runs[0];
    expect([long.envelope![0].beat, long.envelope!.at(-1)!.beat]).toEqual([24, 32]);
  });

  it("S-078: a blend's stutter slice wraps into a stem no longer than the body (it used to read past the end)", () => {
    const blocks: ContractBlock[] = [
      {
        block_id: 'blend', kind: 'blend', from_scene: 'a', to_scene: 'b', length_bars: 2, time_signature: '4/4',
        lanes: [{ stem_ref: 'k', direction: 'hold', fill: 'stutter_roll' }],
      },
    ];
    const stems = { stem_refs: { k: { content_hash: 'h', scene_id: 'a', track_id: 'k', role: null, family: null, bars: 1 } } };
    const runs = planGeometry({ blocks }, stems, { bpm: 120 }).layers[0].runs;
    const fills = runs.filter((r) => r.kind === 'fill');
    expect(fills).toHaveLength(8);
    // A 1-bar (4-beat) kick: body 4 beats from 0, so the slice is (0 + 4) mod 4 = the loop's downbeat.
    expect(new Set(fills.map((f) => f.sourceOffsetBeats))).toEqual(new Set([0]));
    expect(fills.every((f) => f.passes[0].sourceOffsetBeats + f.passes[0].lengthBeats <= f.loopBeats)).toBe(true);
  });

  it('a cross-meter guest wraps by its OWN loop, not the block meter', () => {
    const geometry = planGeometry(lowerLiteral(guestRun().doc, CATALOG), CATALOG, { bpm: 120 });
    const kick = geometry.layers.find((l) => l.stemRef === 't_a_kick')!.runs;
    const inC = kick[kick.length - 1];
    expect(geometry.blocks[inC.blockIndex].meter).toBe('3/4');
    expect(inC.loopBeats).toBe(16); // a 4-bar 4/4 loop, in a 3/4 block (whose own loop would be 12)
    expect(inC.passes.map((p) => [p.startBeat, p.lengthBeats, p.sourceOffsetBeats])).toEqual([
      [76, 4, 12],
      [80, 8, 0],
    ]);
  });

  it('exit_bar null / 0 mean "to the block end", like absent (the compiler reads them falsy)', () => {
    const lane = (exit: unknown) => ({ stem_ref: 'x', enter_bar: 2, fade_in_beats: 0, exit_bar: exit }) as never;
    const stems = { stem_refs: { x: { content_hash: 'h', scene_id: 's', track_id: 't', role: null, family: null, bars: 4 } } };
    const plan = (exit: unknown) =>
      planGeometry(
        { blocks: [{ block_id: 'b', kind: 'section', scene_id: 's', length_bars: 6, time_signature: '4/4', lanes: [lane(exit)] }] },
        stems,
        { bpm: 120 }
      ).layers[0].runs[0];
    const absent = plan(undefined);
    expect(absent.lengthBeats).toBe(20);
    expect(plan(null)).toEqual(absent);
    expect(plan(0)).toEqual(absent);
    expect(plan(4).lengthBeats).toBe(8); // EXCLUSIVE: bars 2-3
  });

  it('a blend body longer than its stem wraps like the clip plan, and beds are render-only', () => {
    const geometry = planGeometry(
      {
        blocks: [
          {
            block_id: 'bl', kind: 'blend', from_scene: 'a', to_scene: 'b', length_bars: 4, time_signature: '4/4',
            lanes: [{ stem_ref: 'x', direction: 'in' }], bed: { ref: 'bed:bl' },
          },
        ],
      },
      { stem_refs: { x: { content_hash: 'h', scene_id: 'b', track_id: 't', role: null, family: null, bars: 2 } } },
      { bpm: 120 }
    );
    const run = geometry.layers[0].runs[0];
    expect(run.passes.map((p) => [p.startBeat, p.lengthBeats, p.sourceOffsetBeats])).toEqual([
      [0, 8, 0],
      [8, 8, 0],
    ]);
    expect(run.envelope!.at(-1)).toEqual({ beat: 16, gain: 1 });
    expect(geometry.renderedOnly).toEqual([{ blockId: 'bl', stemRef: 'bed:bl', kind: 'ai_seam_bed', bar: 1, bars: 4 }]);
  });

  it('equalPowerFade is the compiler _env curve (17 breakpoints, sin in / cos out, 6 decimals)', () => {
    const fadeIn = equalPowerFade(0, 16, 'in');
    expect(fadeIn).toHaveLength(17);
    expect(fadeIn[8]).toEqual({ beat: 8, gain: 0.707107 });
    expect(fadeIn.map((p) => p.gain)).toEqual([...fadeIn.map((p) => p.gain)].sort((a, b) => a - b));
    expect(equalPowerFade(0, 16, 'out').map((p) => p.gain)).toEqual([...fadeIn.map((p) => p.gain)].reverse());
  });

  it('frameAtBeat follows the plan convention', () => {
    const contract = readJson<ArrangementContract>('rhythm-cycle/contract.json');
    const j15 = planGeometry(contract, contract, { bpm: 113, sampleRate: 48000 });
    const compiler = planGeometry(contract, contract, { bpm: 113, sampleRate: 48000 }, { frames: 'compiler' });
    const fpb = (48000 * 60) / 113;
    expect(frameAtBeat(j15, 100)).toBe(jsRound(100 * fpb));
    // Compiler: block 4 (a blend) starts after three 8-bar sections, each rounded on its own.
    const b3 = compiler.blocks[3];
    expect(b3.startFrame).toBe(3 * jsRound(32 * fpb));
    expect(frameAtBeat(compiler, b3.startBeat + 1)).toBe(b3.startFrame! + jsRound(fpb));
    expect(() => frameAtBeat(planGeometry(contract, contract, { bpm: 113 }), 1)).toThrow(/no sample rate/);
  });

  it('without a sample rate there are no frame fields at all', () => {
    const geometry = planGeometry(lowerLiteral(paint().doc, CATALOG), CATALOG, { bpm: 120 });
    const json = JSON.stringify(geometry);
    expect(json).not.toMatch(/Frame|"frame"/);
    expect(geometry.sampleRate).toBeUndefined();
  });
});
