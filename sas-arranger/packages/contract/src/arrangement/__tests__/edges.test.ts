/**
 * Exact run edges (S-063c): `planGeometry(…, { edges: 'exact' })` marks every
 * lane run edge a sidecar can't reproduce and lists the windowed renders the
 * desktop makes once each. Golden: fixtures/literal/edges/exact.json
 * (UPDATE_GOLDEN=1 rewrites it). The default edges, and the compiler
 * convention (the cloud render), keep J14's marks — geometry.json pins those.
 */
import { describe, expect, it } from 'vitest';

import { jsRound } from '../../time';
import { edgeRenderKey } from '../edges';
import { planGeometry } from '../geometry';
import { lowerLiteral } from '../lower';
import type { ArrangementGeometry, GeometryRun, SceneCatalog } from '../types';
import { expectGolden, readJson } from './helpers';
import { edges, entryPasses, exitOnly, onePass, phaseSegments, span, type Scenario } from './scenarios';

const scenario: Scenario = edges();
const lowered = lowerLiteral(scenario.doc, scenario.lowerCatalog);
const tempo = { bpm: scenario.bpm, sampleRate: scenario.sampleRate };
const exact = planGeometry(lowered, scenario.lowerCatalog, tempo, { edges: 'exact' });
const fpb = (scenario.sampleRate * 60) / scenario.bpm;

/** The lane runs of one stem, as [block index, start beat, entry, exit] plus their edge beats. */
function edgesOf(geometry: ArrangementGeometry, stemRef: string) {
  return geometry.layers
    .find((l) => l.stemRef === stemRef)!
    .runs.filter((r) => r.kind === 'lane')
    .map((r) => [r.blockIndex, r.startBeat, r.entry, r.entryLoopBeat ?? null, r.exit, r.exitLoopBeat ?? null]);
}

/** Only what an edge plan decides, per lane run (the golden's shape). */
function edgeView(geometry: ArrangementGeometry) {
  const pick = (r: GeometryRun) =>
    Object.fromEntries(
      (
        [
          'blockId', 'startBeat', 'lengthBeats', 'sourceOffsetBeats', 'entry', 'entryLoopBeat', 'entryKey', 'coldEndBeat', 'exit',
          'exitLoopBeat', 'exitKey', 'tailKey', 'spanKey', 'continues', 'startFrame', 'endFrame', 'coldEndFrame', 'sourceOffsetFrames', 'segments',
        ] as const
      )
        .filter((k) => r[k] !== undefined)
        .map((k) => [k, r[k]])
    );
  return {
    runs: geometry.layers.map((l) => ({ stemRef: l.stemRef, runs: l.runs.filter((r) => r.kind === 'lane').map(pick) })),
    edgeRenders: geometry.edgeRenders,
  };
}

describe("edges: 'exact' (S-063c)", () => {
  it('golden: literal/edges/exact.json', () => {
    expectGolden('literal/edges/exact.json', edgeView(exact));
  });

  it('a mask entering at bar 3 of a 4-bar loop: an ENTRY render at loop beat 8 up to the first seam', () => {
    const bass = exact.layers.find((l) => l.stemRef === 't_a_bass')!.runs.filter((r) => r.kind === 'lane');
    expect(bass[0]).toMatchObject({ startBeat: 8, entry: 'entry', entryLoopBeat: 8, coldEndBeat: 16, entryKey: edgeRenderKey('entry', 8) });
    // The entry render covers [8, 16) of the loop: it plays from the run start to the seam.
    const render = exact.edgeRenders!.find((e) => e.stemRef === 't_a_bass' && e.kind === 'entry')!;
    expect(bass[0].coldEndFrame! - bass[0].startFrame!).toBe(render.loopFrames! - render.loopFrame!);
    // The same run under the default edges reads cold[8…] (J14).
    const plain = planGeometry(lowered, scenario.lowerCatalog, tempo).layers.find((l) => l.stemRef === 't_a_bass')!.runs[0];
    expect([plain.entry, plain.coldEndBeat, plain.entryLoopBeat]).toEqual(['cold', 16, undefined]);
  });

  it('a mid-pass exit: an EXIT render at the loop beat it stops on, placed at the run end', () => {
    expect(edgesOf(exact, 't_a_pad')[0]).toEqual([0, 0, 'cold', null, 'exitTail', 8]);
    const pad = exact.layers.find((l) => l.stemRef === 't_a_pad')!.runs[0];
    expect(pad.endFrame).toBe(jsRound(24 * fpb));
    expect(exact.edgeRenders!.find((e) => e.stemRef === 't_a_pad' && e.kind === 'exit')).toMatchObject({ loopBeat: 8, loopBeats: 16 });
  });

  it('a linked copy shares its edge renders: listed once per (stem, kind, loop beat), with its uses', () => {
    expect(exact.edgeRenders!.map((e) => [e.stemRef, e.kind, e.loopBeat, e.uses])).toEqual([
      ['t_a_kick', 'exit', 12, 1],
      ['t_a_bass', 'entry', 8, 2], // the verse and its linked copy
      ['t_a_pad', 'entry', 8, 1],
      ['t_a_pad', 'exit', 8, 3], // the verse, its linked copy, and the pad's guest run in the chorus
      ['t_b_kick', 'entry', 0, 1], // chorus′: ONE pass from silence ending on its seam decays as its own tail
      ['t_b_kick', 'span', 0, 1], // chorus (6 of 8 bars): starts cold and stops inside one pass — a span [0, 24)
      ['t_b_lead', 'span', 0, 1],
      ['t_b_chords', 'entry', 0, 1],
      ['t_b_chords', 'span', 0, 1],
    ]);
    const bass = exact.layers.find((l) => l.stemRef === 't_a_bass')!.runs;
    expect(bass.map((r) => [r.blockId, r.entryKey])).toEqual([
      ['arr-edges:i1', edgeRenderKey('entry', 8)],
      ['arr-edges:verse2', edgeRenderKey('entry', 8)],
    ]);
  });

  it("guest entries: run-anchored starts cold; a guest with phase 'host' entering mid-loop gets an entry render", () => {
    // a's kick: a guest in the chorus from bar 4 (phase 0 at its run start) → cold, then cyclic into chorus′.
    const kick = edgesOf(exact, 't_a_kick');
    expect(kick.slice(1, 3)).toEqual([
      [1, 44, 'cold', null, 'continue', null],
      [2, 56, 'cyclic', null, 'exitTail', 12], // …then the verse copy re-anchors it (below)
    ]);
    // a's pad, phase 'host', entering the chorus at bar 3: loop beat 8 of its 4-bar loop.
    // (It stops after the chorus's bar 6, at loop beat 8: an exit render too.)
    expect(edgesOf(exact, 't_a_pad')[1]).toEqual([1, 40, 'entry', 8, 'exitTail', 8]);
  });

  it('a phase jump exits and re-enters instead of splicing (the chorus is 6 of its 8 bars)', () => {
    // b's kick: chorus (6 bars = 24 of 32 beats) → chorus′ re-anchors at bar 1.
    expect(edgesOf(exact, 't_b_kick').slice(0, 2)).toEqual([
      [1, 32, 'cold', null, 'exitTail', 24],
      [2, 56, 'cold', null, 'tail', null],
    ]);
    // J14 spliced it: continue → cyclic.
    const plain = planGeometry(lowered, scenario.lowerCatalog, tempo);
    expect(edgesOf(plain, 't_b_kick').slice(0, 2)).toEqual([
      [1, 32, 'cold', null, 'continue', null],
      [2, 56, 'cyclic', null, 'tail', null],
    ]);
    // a's kick, a guest carried into the verse copy, where home anchoring restarts it: exit at 12, cold entry.
    expect(edgesOf(exact, 't_a_kick')[3]).toEqual([3, 88, 'cold', null, 'tail', null]);
    expect(exact.layers.find((l) => l.stemRef === 't_a_kick')!.runs[3].continues).toBeUndefined();
  });

  it('a run that fades out to silence needs no exit render: cut', () => {
    expect(edgesOf(exact, 't_b_lead')[1]).toEqual([2, 56, 'cold', null, 'cut', null]);
    // The chorus's own exit (the jump) — a span, as it starts and stops inside one pass — not the fade.
    expect(exact.edgeRenders!.some((e) => e.stemRef === 't_b_lead' && e.kind === 'span' && e.toBeat === 24)).toBe(true);
  });

  it("a layer the host can't render from a loop position keeps J14's marks", () => {
    const catalog: SceneCatalog = {
      ...scenario.lowerCatalog,
      tracks: scenario.lowerCatalog.tracks.map((t) => (t.id === 't_a_bass' ? { ...t, edgeRenders: false } : t)),
    };
    const g = planGeometry(lowered, catalog, tempo, { edges: 'exact' });
    expect(edgesOf(g, 't_a_bass')[0]).toEqual([0, 8, 'cold', null, 'tail', null]);
    expect(g.edgeRenders!.some((e) => e.stemRef === 't_a_bass')).toBe(false);
  });

  it('the compiler convention (the cloud render) ignores exact edges; the default leaves no edge list', () => {
    const cloud = planGeometry(lowered, scenario.lowerCatalog, tempo, { edges: 'exact', frames: 'compiler' });
    expect(cloud.edgeRenders).toBeUndefined();
    expect(edgesOf(cloud, 't_a_bass')[0][2]).toBe('cold');
    expect(planGeometry(lowered, scenario.lowerCatalog, tempo).edgeRenders).toBeUndefined();
    // …and exact edges change marks only: every read and frame is the same.
    const plain = planGeometry(lowered, scenario.lowerCatalog, tempo);
    const reads = (g: ArrangementGeometry) => g.layers.map((l) => l.runs.map((r) => [r.startFrame, r.endFrame, r.passes]));
    expect(reads(exact)).toEqual(reads(plain));
  });

  it('keys are canonical JSON of the version, kind and loop beat (6 decimals)', () => {
    expect(edgeRenderKey('entry', 8)).toBe('{"kind":"entry","loopBeat":8,"v":2}');
    expect(edgeRenderKey('exit', 1 / 3)).toBe('{"kind":"exit","loopBeat":0.333333,"v":2}');
    expect(exact.edgeRenders!.filter((e) => e.kind === 'entry').every((e) => e.withTail === true)).toBe(true);
    expect(exact.edgeRenders!.filter((e) => e.kind === 'exit').every((e) => e.withTail === undefined)).toBe(true);
    const golden = readJson<{ edgeRenders: unknown[] }>('literal/edges/exact.json');
    expect(golden.edgeRenders.length).toBe(exact.edgeRenders!.length);
  });
});

describe("after an entry (S-063c refinement): the next full pass is COLD + the entry tail, then CYCLIC", () => {
  const s2 = entryPasses();
  const low2 = lowerLiteral(s2.doc, s2.lowerCatalog);
  const g = planGeometry(low2, s2.lowerCatalog, { bpm: s2.bpm, sampleRate: s2.sampleRate }, { edges: 'exact' });
  const segs = (stemRef: string) =>
    g.layers.find((l) => l.stemRef === stemRef)!.runs[0].segments!.map((x) => [x.source, x.startBeat, x.endBeat ?? null, x.sourceOffsetBeats]);
  const key = edgeRenderKey('entry', 8);

  it('golden: literal/entry-passes/exact.json', () => {
    expectGolden('literal/entry-passes/exact.json', edgeView(g));
  });

  it('an entry at bar 3 of 4, then two more passes: window → cold + entry tail → cyclic → tail', () => {
    expect(segs('t_a_bass')).toEqual([
      ['entry', 8, 16, 0], // the window [8, 16) of the loop
      ['cold', 16, 32, 0], // the next pass from silence…
      ['entry', 16, null, 8], // …with the window's own tail (the entry render past its 8-beat window)
      ['cyclic', 32, 48, 0], // steady state only after a FULL pass
      ['tail', 48, null, 0],
    ]);
    const run = g.layers.find((l) => l.stemRef === 't_a_bass')!.runs[0];
    expect(run.segments!.filter((x) => x.source === 'entry').map((x) => x.key)).toEqual([key, key]);
    // Frames: the tail starts where the window ends, read from the window's length into the render.
    const [window, cold, tail] = run.segments!;
    expect([cold.startFrame, tail.startFrame, tail.sourceOffsetFrames]).toEqual([window.endFrame, window.endFrame, window.endFrame! - window.startFrame!]);
    expect(tail.sourceOffsetFrames).toBe(jsRound(16 * fpbOf(s2)) - jsRound(8 * fpbOf(s2)));
  });

  it('a run that is only an entry window, ending on its seam, decays as the window\u2019s own tail (not the sidecar)', () => {
    expect(segs('t_a_pad')).toEqual([
      ['entry', 8, 16, 0],
      ['entry', 16, null, 8],
    ]);
    expect(g.layers.find((l) => l.stemRef === 't_a_pad')!.runs[0].exit).toBe('tail');
  });

  it('exiting halfway through the cold pass: the usual exit render, and the entry tail still rings', () => {
    expect(segs('t_a_kick')).toEqual([
      ['entry', 8, 16, 0],
      ['cold', 16, 24, 0],
      ['entry', 16, null, 8],
      ['exit', 24, null, 0],
    ]);
    expect(g.edgeRenders!.map((e) => [e.stemRef, e.kind, e.loopBeat, e.uses])).toEqual([
      ['t_a_kick', 'entry', 8, 1],
      ['t_a_kick', 'exit', 8, 1],
      ['t_a_bass', 'entry', 8, 1],
      ['t_a_pad', 'entry', 8, 1],
    ]);
  });

  it("a cold start and a carried-on run keep their shape: cold → cyclic, and one cyclic from the carried phase", () => {
    const kick = exact.layers.find((l) => l.stemRef === 't_a_kick')!.runs;
    expect(kick[0].segments!.map((x) => [x.source, x.startBeat, x.endBeat ?? null])).toEqual([
      ['cold', 0, 16],
      ['cyclic', 16, 32],
      ['tail', 32, null],
    ]);
    expect(kick[2].segments!.map((x) => [x.source, x.startBeat, x.endBeat ?? null, x.sourceOffsetBeats, x.loops ?? null])).toEqual([
      ['cyclic', 56, 88, 12, true],
      ['exit', 88, null, 0, null],
    ]);
  });
});

function fpbOf(s: Scenario): number {
  return (s.sampleRate * 60) / s.bpm;
}

describe('one pass from silence ending on its seam decays as its OWN tail (S-088: the TAIL sidecar is the steady state)', () => {
  const s3 = onePass();
  const g = planGeometry(lowerLiteral(s3.doc, s3.lowerCatalog), s3.lowerCatalog, { bpm: s3.bpm, sampleRate: s3.sampleRate }, { edges: 'exact' });
  const run = (stemRef: string) => g.layers.find((l) => l.stemRef === stemRef)!.runs[0];
  const zero = edgeRenderKey('entry', 0);

  it('golden: literal/one-pass/exact.json', () => {
    expectGolden('literal/one-pass/exact.json', edgeView(g));
  });

  it('a single 4-bar pass of a 4-bar loop: cold, then the entry@0 render read past its window; the mark stays tail', () => {
    const kick = run('t_a_kick');
    expect([kick.entry, kick.exit, kick.tailKey, kick.passes.length]).toEqual(['cold', 'tail', zero, 1]);
    expect(kick.segments!.map((x) => [x.source, x.startBeat, x.endBeat ?? null, x.sourceOffsetBeats, x.key ?? null])).toEqual([
      ['cold', 0, 16, 0, null], // COLD itself is unchanged: it IS the entry@0 window
      ['entry', 16, null, 16, zero], // its tail: the render past its 16-beat window
    ]);
    const tail = kick.segments![1];
    expect(tail.sourceOffsetFrames).toBe(kick.loopFrames); // the whole loop is the window
    expect(g.edgeRenders!.find((e) => e.stemRef === 't_a_kick')).toMatchObject({ kind: 'entry', loopBeat: 0, withTail: true, uses: 1, loopFrame: 0 });
  });

  it('two or more passes ending on a seam keep the steady-state TAIL sidecar', () => {
    const lead = run('t_b_lead');
    expect([lead.entry, lead.exit, lead.tailKey, lead.passes.length]).toEqual(['cold', 'tail', undefined, 2]);
    expect(lead.segments!.map((x) => x.source)).toEqual(['cold', 'cyclic', 'tail']);
    expect(g.edgeRenders!.map((e) => [e.stemRef, e.kind, e.loopBeat])).toEqual([
      ['t_a_kick', 'entry', 0],
      ['t_a_bass', 'entry', 0],
      ['t_a_pad', 'entry', 0],
    ]);
  });

  it('an entry-only window ending on its seam names its own entry render as its tail', () => {
    const s2 = entryPasses();
    const g2 = planGeometry(lowerLiteral(s2.doc, s2.lowerCatalog), s2.lowerCatalog, { bpm: s2.bpm, sampleRate: s2.sampleRate }, { edges: 'exact' });
    const pad = g2.layers.find((l) => l.stemRef === 't_a_pad')!.runs[0];
    expect([pad.exit, pad.tailKey]).toEqual(['tail', pad.entryKey]);
  });

  it('the default edges are untouched: no tailKey, the sidecar tail', () => {
    const plain = planGeometry(lowerLiteral(s3.doc, s3.lowerCatalog), s3.lowerCatalog, { bpm: s3.bpm, sampleRate: s3.sampleRate });
    expect(plain.layers.every((l) => l.runs.every((r) => r.tailKey === undefined && r.segments === undefined))).toBe(true);
  });
});

describe('starting and stopping inside one pass: a SPAN render (its window, then its own tail)', () => {
  const s4 = span();
  const g = planGeometry(lowerLiteral(s4.doc, s4.lowerCatalog), s4.lowerCatalog, { bpm: s4.bpm, sampleRate: s4.sampleRate }, { edges: 'exact' });
  const run = (stemRef: string) => g.layers.find((l) => l.stemRef === stemRef)!.runs[0];
  const view = (stemRef: string) => run(stemRef).segments!.map((x) => [x.source, x.startBeat, x.endBeat ?? null, x.sourceOffsetBeats, x.key ?? null]);

  it('golden: literal/span/exact.json', () => {
    expectGolden('literal/span/exact.json', edgeView(g));
  });

  it('bars 3–6 of an 8-bar loop: one span [8, 24) — no entry or exit render', () => {
    const key = edgeRenderKey('span', 8, 24);
    expect(key).toBe('{"kind":"span","loopBeat":8,"toBeat":24,"v":2}');
    const lead = run('t_b_lead');
    expect([lead.entry, lead.entryLoopBeat, lead.exit, lead.exitLoopBeat, lead.spanKey, lead.entryKey, lead.exitKey]).toEqual([
      'entry', 8, 'exitTail', 24, key, undefined, undefined,
    ]);
    expect(view('t_b_lead')).toEqual([
      ['span', 8, 24, 0, key], // the window
      ['span', 24, null, 16, key], // its own decay, from the window's length into the render
    ]);
    const render = g.edgeRenders!.find((e) => e.stemRef === 't_b_lead')!;
    expect(render).toMatchObject({ kind: 'span', loopBeat: 8, toBeat: 24, withTail: true, uses: 1 });
    expect(lead.segments![1].sourceOffsetFrames).toBe(render.toFrame! - render.loopFrame!);
  });

  it('a cold start exiting at bar 5: a span [0, 16)', () => {
    expect(view('t_b_kick')).toEqual([
      ['span', 0, 16, 0, edgeRenderKey('span', 0, 16)],
      ['span', 16, null, 16, edgeRenderKey('span', 0, 16)],
    ]);
  });

  it('an exit in a LATER pass keeps the steady-state exit render', () => {
    const chords = run('t_b_chords');
    expect([chords.passes.length, chords.spanKey, chords.exitKey]).toEqual([2, undefined, edgeRenderKey('exit', 16)]);
    expect(view('t_b_chords').map((x) => x[0])).toEqual(['cold', 'cyclic', 'exit']);
    expect(g.edgeRenders!.map((e) => [e.stemRef, e.kind, e.loopBeat, e.toBeat ?? null])).toEqual([
      ['t_b_kick', 'span', 0, 16],
      ['t_b_lead', 'span', 8, 24],
      ['t_b_chords', 'exit', 16, null],
    ]);
  });
});

describe("an AUDIO layer ('exit-only'): J14 entries, exact exits (its insert-FX tail)", () => {
  const s5 = exitOnly();
  const g = planGeometry(lowerLiteral(s5.doc, s5.lowerCatalog), s5.lowerCatalog, { bpm: s5.bpm, sampleRate: s5.sampleRate }, { edges: 'exact' });
  const run = (stemRef: string) => g.layers.find((l) => l.stemRef === stemRef)!.runs[0];
  const view = (stemRef: string) => run(stemRef).segments!.map((x) => [x.source, x.startBeat, x.endBeat ?? null, x.sourceOffsetBeats, x.key ?? null]);

  it('golden: literal/exit-only/exact.json', () => {
    expectGolden('literal/exit-only/exact.json', edgeView(g));
  });

  it("a mid-loop entry keeps J14 (cold[offset…]); its mid-pass exit gets an exact exit render", () => {
    const bass = run('t_a_bass');
    expect([bass.entry, bass.entryKey, bass.exit, bass.exitLoopBeat, bass.exitKey]).toEqual(['cold', undefined, 'exitTail', 8, edgeRenderKey('exit', 8)]);
    expect(view('t_a_bass')).toEqual([
      ['cold', 8, 16, 8, null], // cold[8…]: a recording can't start from silence mid-sound
      ['cyclic', 16, 24, 0, null],
      ['exit', 24, null, 0, edgeRenderKey('exit', 8)],
    ]);
  });

  it('inside one pass: no span on a recording — a J14 entry plus an exit render (the full-edge kick gets its span)', () => {
    expect(view('t_a_pad')).toEqual([
      ['cold', 4, 12, 4, null],
      ['exit', 12, null, 0, edgeRenderKey('exit', 12)],
    ]);
    expect(run('t_a_pad').spanKey).toBeUndefined();
    expect(run('t_a_kick').spanKey).toBe(edgeRenderKey('span', 4, 12));
    expect(g.edgeRenders!.map((e) => [e.stemRef, e.kind, e.loopBeat, e.toBeat ?? null])).toEqual([
      ['t_a_kick', 'span', 4, 12],
      ['t_a_bass', 'exit', 8, null],
      ['t_a_pad', 'exit', 12, null],
    ]);
  });

  it("an exit-only layer never gets an entry, span or own-tail render; false keeps J14 entirely", () => {
    const one = onePass();
    const audio = { ...one.lowerCatalog, tracks: one.lowerCatalog.tracks.map((t) => ({ ...t, edgeRenders: 'exit-only' as const })) };
    const g1 = planGeometry(lowerLiteral(one.doc, audio), audio, { bpm: one.bpm, sampleRate: one.sampleRate }, { edges: 'exact' });
    expect(g1.edgeRenders).toEqual([]); // one pass ending on its seam: the steady-state tail sidecar, not an entry@0 tail
    expect(g1.layers.every((l) => l.runs.every((r) => r.tailKey === undefined))).toBe(true);
    const none = { ...s5.lowerCatalog, tracks: s5.lowerCatalog.tracks.map((t) => (t.id === 't_a_bass' ? { ...t, edgeRenders: false } : t)) };
    const g2 = planGeometry(lowerLiteral(s5.doc, none), none, { bpm: s5.bpm, sampleRate: s5.sampleRate }, { edges: 'exact' });
    expect(g2.layers.find((l) => l.stemRef === 't_a_bass')!.runs[0].exit).toBe('cut');
  });
});

describe('phase segments (S-098) under exact edges: the jump exits and re-enters', () => {
  const s6 = phaseSegments();
  const g = planGeometry(lowerLiteral(s6.doc, s6.lowerCatalog), s6.lowerCatalog, { bpm: s6.bpm, sampleRate: s6.sampleRate }, { edges: 'exact' });
  it('golden: literal/phase-segments/exact.json', () => {
    expectGolden('literal/phase-segments/exact.json', edgeView(g));
  });
  it('the kick exits at bar 7 and enters again from loop beat 0; the bass never splits', () => {
    expect(edgesOf(g, 't_a_kick')).toEqual([
      [0, 0, 'cold', null, 'exitTail', 8],
      [0, 24, 'cold', null, 'exitTail', 8], // loop beats 0, 4, then the verse ends mid-pass
    ]);
    expect(edgesOf(g, 't_a_bass')).toEqual([[0, 0, 'cold', null, 'tail', null]]);
  });
});
