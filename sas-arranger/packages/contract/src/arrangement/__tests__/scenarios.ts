/**
 * The literal-lowering scenarios behind fixtures/literal/<name>/: each is an
 * op log over a fixture catalog, applied from an empty slot. Their lowered
 * blocks, contract and geometry are the golden files.
 */
import { applyOps } from '../apply';
import { keyBetween, orderedInstances } from '../order';
import { seedOps } from '../seed';
import {
  asArrangementId,
  asInstanceId,
  asSceneId,
  asTrackId,
  asVariantId,
  type ArrangementDoc,
  type Op,
  type SceneCatalog,
  type SceneId,
} from '../types';
import { readJson } from './helpers';

export interface Scenario {
  name: string;
  /** What the scenario pins, for the fixture README. */
  about: string;
  catalog: SceneCatalog;
  /** The catalog the doc is LOWERED with (differs for a deleted scene). */
  lowerCatalog: SceneCatalog;
  ops: Op[];
  doc: ArrangementDoc;
  bpm: number;
  sampleRate: number;
}

export const CATALOG = readJson<SceneCatalog>('literal/catalog.json');
export const CATALOG_113 = readJson<SceneCatalog>('literal/catalog-113.json');
/** CATALOG plus a crash cymbal (verse) and two mix-assets stems (chorus): an impact hit and a riser. */
export const CATALOG_FX = readJson<SceneCatalog>('literal/catalog-fx.json');

/** CATALOG plus a 6/8 scene (sc_d: a 2-bar loop, 6 qn) with one track, t_d_fiddle (S-373: eighths are its beats). */
export const CATALOG_68 = readJson<SceneCatalog>('literal/catalog-68.json');

const I = asInstanceId;
const V = asVariantId;
const T = asTrackId;
const S = asSceneId;

function build(
  name: string,
  about: string,
  catalog: SceneCatalog,
  order: string[],
  edit: (ids: { i: (n: number) => ReturnType<typeof I>; v: (n: number) => ReturnType<typeof V> }) => Op[],
  extra: Partial<Pick<Scenario, 'lowerCatalog' | 'bpm' | 'sampleRate'>> = {}
): Scenario {
  const arrangementId = asArrangementId(`arr-${name}`);
  const ids = { i: (n: number) => I(`${arrangementId}:i${n}`), v: (n: number) => V(`${arrangementId}:v${n}`) };
  const seed = seedOps(catalog, order.map((s) => S(s)), { arrangementId, projectId: 'proj-literal', name });
  const seeded = applyOps(null, seed, { catalog });
  const edits = edit(ids);
  const result = applyOps(seeded.doc, edits, { catalog });
  if (seeded.dropped.length > 0 || result.dropped.length > 0 || !result.doc) {
    throw new Error(`scenario ${name}: ${JSON.stringify([...seeded.dropped, ...result.dropped])}`);
  }
  return {
    name,
    about,
    catalog,
    lowerCatalog: extra.lowerCatalog ?? catalog,
    ops: [...seeded.applied, ...result.applied],
    doc: result.doc,
    bpm: extra.bpm ?? 120,
    sampleRate: extra.sampleRate ?? 48000,
  };
}

/** Everything you paint plays exactly: masks, offs, fades (one across a wrap), gains, two lanes of one stem. */
export const paint = (): Scenario =>
  build('paint', 'what you paint is what plays: masks, offs, fades (one across a loop wrap), gains, two lanes of one stem in one block', CATALOG, ['sc_a', 'sc_b', 'sc_c'], ({ v }) => [
    { op: 'set_variant_length', variantId: v(1), lengthBars: 8 },
    { op: 'set_layer_play', variantId: v(1), trackId: T('t_a_bass'), play: { mask: '00111111' } },
    { op: 'set_layer_fade', variantId: v(1), trackId: T('t_a_bass'), fadeInBeats: 12 },
    { op: 'set_layer_play', variantId: v(1), trackId: T('t_a_pad'), play: 'off' },
    { op: 'set_layer_fade', variantId: v(1), trackId: T('t_a_kick'), fadeInBeats: 2 },
    { op: 'set_layer_play', variantId: v(2), trackId: T('t_b_lead'), play: { mask: '11001100' } },
    { op: 'set_layer_gain', variantId: v(2), trackId: T('t_b_chords'), gainDb: -3 },
    { op: 'set_layer_fade', variantId: v(2), trackId: T('t_b_chords'), fadeOutBeats: 4 },
    { op: 'set_layer_play', variantId: v(3), trackId: T('t_c_bell'), play: 'off' },
  ]);

/**
 * a's kick painted across a → b → b′ → c (a guest in b, b′ and the 3/4 c:
 * one run, never restarting); b's lead crossing b → b′ as a home run (the
 * host re-anchors: a phase jump); b's chords doing the same with phase 'run'
 * (no jump); a's pad entering b mid-way as a guest (run-anchored at 0).
 */
export const guestRun = (): Scenario =>
  build('guest-run', "guest runs: a's kick across a b b' c, a home phase jump, a phase override, a mid-instance guest entry", CATALOG, ['sc_a', 'sc_b', 'sc_b', 'sc_c'], ({ v }) => [
    { op: 'set_variant_length', variantId: v(1), lengthBars: 6 },
    { op: 'set_variant_length', variantId: v(2), lengthBars: 6 },
    { op: 'set_variant_length', variantId: v(3), lengthBars: 7 },
    { op: 'set_layer_play', variantId: v(2), trackId: T('t_a_kick'), play: 'on' },
    { op: 'set_layer_play', variantId: v(3), trackId: T('t_a_kick'), play: 'on' },
    { op: 'set_layer_play', variantId: v(4), trackId: T('t_a_kick'), play: 'on' },
    { op: 'set_layer_phase', variantId: v(3), trackId: T('t_b_chords'), phase: 'run' },
    { op: 'set_layer_play', variantId: v(2), trackId: T('t_a_pad'), play: { mask: '000111' } },
    { op: 'set_layer_play', variantId: v(4), trackId: T('t_c_bell'), play: 'off' },
  ]);

/** Linked vs independent copies, a reorder, make-unique: edits land where the links say. */
export const copies = (): Scenario =>
  build('copies', 'linked vs independent copies, reorder, make unique, labels', CATALOG, ['sc_a', 'sc_b'], ({ i, v }) => [
    { op: 'duplicate_instance', sourceInstanceId: i(2), newInstanceId: I('arr-copies:linked'), orderKey: keyBetween('a1', null), linked: true },
    {
      op: 'duplicate_instance',
      sourceInstanceId: i(2),
      newInstanceId: I('arr-copies:copy'),
      orderKey: 'a3',
      linked: false,
      newVariantId: V('arr-copies:v-copy'),
    },
    { op: 'move_instance', instanceId: I('arr-copies:copy'), orderKey: keyBetween(null, 'a0') },
    { op: 'set_layer_play', variantId: v(2), trackId: T('t_b_lead'), play: 'off' },
    { op: 'set_layer_play', variantId: V('arr-copies:v-copy'), trackId: T('t_b_chords'), play: 'off' },
    { op: 'make_unique', instanceId: I('arr-copies:linked'), newVariantId: V('arr-copies:v-unique') },
    { op: 'set_layer_play', variantId: V('arr-copies:v-unique'), trackId: T('t_b_kick'), play: 'off' },
    { op: 'set_instance_label', instanceId: I('arr-copies:linked'), label: 'Chorus 2' },
    { op: 'set_instance_color', instanceId: i(1), color: '#7c3aed' },
  ]);

/** Masks survive a shrink (truncated) and a grow (padded with each lane's last state). */
export const resize = (): Scenario =>
  build('resize', 'resize with masks: truncate on shrink, pad with the last state on grow', CATALOG, ['sc_b'], ({ v }) => [
    { op: 'set_layer_play', variantId: v(1), trackId: T('t_b_lead'), play: { mask: '11110000' } },
    { op: 'set_layer_play', variantId: v(1), trackId: T('t_b_chords'), play: { mask: '00001111' } },
    { op: 'set_variant_length', variantId: v(1), lengthBars: 6 },
    { op: 'set_variant_length', variantId: v(1), lengthBars: 10 },
  ]);

/** A 3/4 scene around a 4/4 one, with cross-meter guests both ways. */
export const mixedMeters = (): Scenario =>
  build('mixed-meters', 'mixed meters: c (3/4) a (4/4) c, with cross-meter guests both ways', CATALOG, ['sc_c', 'sc_a', 'sc_c'], ({ v }) => [
    { op: 'set_layer_play', variantId: v(1), trackId: T('t_a_bass'), play: 'on' },
    { op: 'set_layer_play', variantId: v(3), trackId: T('t_a_bass'), play: 'on' },
    { op: 'set_layer_play', variantId: v(2), trackId: T('t_c_bell'), play: 'on' },
    { op: 'set_layer_play', variantId: v(2), trackId: T('t_a_pad'), play: 'off' },
  ]);

/** Scene b deleted after arranging: its instance stays, silent; a's kick run breaks around it. */
export const missingScene = (): Scenario =>
  build('missing-scene', 'a deleted scene: its instance is kept silent and a guest run breaks around it', CATALOG, ['sc_a', 'sc_b', 'sc_c'], ({ v }) => [
    { op: 'set_layer_play', variantId: v(2), trackId: T('t_a_kick'), play: 'on' },
    { op: 'set_layer_play', variantId: v(3), trackId: T('t_a_kick'), play: 'on' },
  ], {
    lowerCatalog: {
      scenes: CATALOG.scenes.filter((s) => s.id !== 'sc_b'),
      tracks: CATALOG.tracks.filter((t) => t.homeSceneId !== 'sc_b'),
    },
  });

/** J15 at 113 BPM / 48 kHz: one 144-bar instance of a 4-bar loop (≈ 5:06, 36 passes in one run). */
export const long113One = (): Scenario =>
  build('long-113-one', 'J15 frames at 113 BPM / 48 kHz: one 144-bar instance of a 4-bar loop (36 passes in one run, ~5:06)', CATALOG_113, ['sc_loop'], ({ v }) => [
    { op: 'set_variant_length', variantId: v(1), lengthBars: 144 },
  ], { bpm: 113, sampleRate: 48000 });

/** J15 at 113 BPM / 48 kHz: 36 four-bar instances, with a 3-bar shaker guest running across all of them. */
export const long113Many = (): Scenario =>
  build('long-113-many', 'J15 frames at 113 BPM / 48 kHz: 36 four-bar instances (home lanes re-anchor) and a 3-bar guest run across them all (one chained source)', CATALOG_113, new Array<string>(36).fill('sc_loop'), ({ v }) =>
    [...Array(36).keys()].map((k) => ({
      op: 'set_layer_play' as const,
      variantId: v(k + 1),
      trackId: T('t_shaker'),
      play: 'on' as const,
    })),
    { bpm: 113, sampleRate: 48000 });

/**
 * Every user-placeable treatment (Phase 6), at 113 BPM / 44.1 kHz (a
 * non-integer frames-per-beat): fills, a stutter, reverse, gaps (one a whole
 * bar), sweeps (one across the pad's loop seam, one clamped at the chorus
 * end), a tape stop, a bar loop, a crash on a lane that is off, an impact on
 * a guest lane, asset hits and a riser into the chorus, a lane gain riding on
 * its treatments, a linked chorus copy carrying them, and one left past the
 * bridge's end by a resize (deferred).
 */
export const treatments = (): Scenario =>
  build('treatments', 'every user-placed treatment type: fills, stutter, reverse, gaps, sweeps (across a loop seam, clamped at the end), tape stop, bar loop, crash on an off lane, impact on a guest lane, asset hit + a riser into the chorus, a lane gain, a linked copy, one deferred past the end', CATALOG_FX, ['sc_a', 'sc_b', 'sc_c'], ({ i, v }) => {
    const put = (variant: ReturnType<typeof V>, trackId: string, id: string, type: string, bar: number, params?: Record<string, number | string>): Op => ({
      op: 'set_treatment',
      variantId: variant,
      trackId: T(trackId),
      treatment: params ? { id, type: type as never, bar, params } : { id, type: type as never, bar },
    });
    return [
      { op: 'set_variant_length', variantId: v(1), lengthBars: 8 },
      // Verse: the kick's fills, the bass (−2 dB) reversed and gapped, the pad swept across its loop seam.
      put(v(1), 't_a_kick', 'k1', 'gap', 2, { beats: 4 }),
      put(v(1), 't_a_kick', 'k2', 'fill_roll8', 4),
      put(v(1), 't_a_kick', 'k3', 'stutter', 6, { repeats: 6 }),
      put(v(1), 't_a_kick', 'k4', 'fill_accel', 8),
      { op: 'set_layer_gain', variantId: v(1), trackId: T('t_a_bass'), gainDb: -2 },
      put(v(1), 't_a_bass', 'b1', 'reverse_bar', 4),
      put(v(1), 't_a_bass', 'b2', 'gap', 8, { beats: 1.5 }),
      put(v(1), 't_a_pad', 'p1', 'hp_sweep', 3, { bars: 4, end_hz: 900, start_hz: 40 }),
      // The crash is off in the verse, but its washed downbeat is placed on bar 1.
      { op: 'set_layer_play', variantId: v(1), trackId: T('t_a_crash'), play: 'off' },
      put(v(1), 't_a_crash', 'c1', 'crash_wash', 1),
      // A riser (a guest lane: nothing else plays) resolving into the chorus downbeat.
      put(v(1), 't_b_riser', 'r1', 'asset_riser', 8, { beats: 6 }),
      // Chorus: assets as a palette (their lanes off), the crash's impact as a guest.
      { op: 'set_layer_play', variantId: v(2), trackId: T('t_b_impact'), play: 'off' },
      { op: 'set_layer_play', variantId: v(2), trackId: T('t_b_riser'), play: 'off' },
      put(v(2), 't_b_impact', 'h1', 'asset_hit', 1, { gain_db: -3 }),
      put(v(2), 't_a_crash', 'i1', 'impact_hit', 1, { taps: 2 }),
      put(v(2), 't_b_kick', 'k1', 'fill_roll16', 8),
      put(v(2), 't_b_lead', 'l1', 'tape_stop', 8, { beats: 1 }),
      put(v(2), 't_b_chords', 'c1', 'loop', 3, { bars: 2, window_bars: 1 }),
      put(v(2), 't_b_chords', 'c2', 'lp_sweep', 7, { bars: 4 }),
      // Bridge (3/4): a roll in its meter, a default gap, a reverse; one stutter left past the end.
      put(v(3), 't_c_perc', 'p1', 'fill_roll8', 4),
      put(v(3), 't_c_bell', 'b1', 'gap', 2),
      put(v(3), 't_c_bell', 'b2', 'reverse_bar', 4),
      { op: 'set_variant_length', variantId: v(3), lengthBars: 5 },
      put(v(3), 't_c_perc', 'p2', 'stutter', 5, { repeats: 3 }),
      { op: 'set_variant_length', variantId: v(3), lengthBars: 4 },
      // A linked chorus copy at the end: the same treatments play there too.
      { op: 'duplicate_instance', sourceInstanceId: i(2), newInstanceId: I('arr-treatments:chorus2'), orderKey: 'a3', linked: true },
    ];
  }, { bpm: 113, sampleRate: 44100 });

/**
 * Exact run edges (S-063c): verse (8 bars of a 4-bar loop) · chorus (6 bars
 * of an 8-bar loop) · chorus′ · a LINKED copy of the verse. The bass enters at
 * bar 3 (mid-loop: an entry render); the pad exits after bar 6 (mid-pass: an
 * exit render); the linked copy shares both. a's kick is a guest in the
 * chorus from bar 4 (run-anchored: cold) carrying on through chorus′, then
 * re-anchors in the verse copy (a phase jump: exit + cold entry); a's pad is a
 * guest with phase 'host' entering the chorus at bar 3 (an entry render). The
 * chorus's home layers re-anchor at chorus′ (6 of 8 bars: phase jumps); its
 * lead fades out mid-pass (nothing left to ring: cut).
 */
export const edges = (): Scenario =>
  build('edges', 'exact run edges (S-063c): a mid-loop entry, a mid-pass exit, a linked copy sharing both, guest entries, phase jumps that exit and re-enter, a fade-out that needs no tail', CATALOG, ['sc_a', 'sc_b', 'sc_b'], ({ i, v }) => [
    { op: 'set_variant_length', variantId: v(1), lengthBars: 8 },
    { op: 'set_layer_play', variantId: v(1), trackId: T('t_a_bass'), play: { mask: '00111111' } },
    { op: 'set_layer_play', variantId: v(1), trackId: T('t_a_pad'), play: { mask: '11111100' } },
    { op: 'set_variant_length', variantId: v(2), lengthBars: 6 },
    { op: 'set_layer_play', variantId: v(2), trackId: T('t_a_kick'), play: { mask: '000111' } },
    { op: 'set_layer_play', variantId: v(3), trackId: T('t_a_kick'), play: 'on' },
    { op: 'set_layer_phase', variantId: v(2), trackId: T('t_a_pad'), phase: 'host' },
    { op: 'set_layer_play', variantId: v(2), trackId: T('t_a_pad'), play: { mask: '001111' } },
    { op: 'set_layer_play', variantId: v(3), trackId: T('t_b_lead'), play: { mask: '11111100' } },
    { op: 'set_layer_fade', variantId: v(3), trackId: T('t_b_lead'), fadeOutBeats: 4 },
    { op: 'duplicate_instance', sourceInstanceId: i(1), newInstanceId: I('arr-edges:verse2'), orderKey: 'a3', linked: true },
  ]);

/**
 * After an entry (S-063c refinement): a 12-bar verse of a 4-bar loop. The
 * bass enters at bar 3 — its entry window (bars 3–4), then a COLD pass with
 * the entry render's tail over it (bars 5–8), then CYCLIC (bars 9–12). The pad
 * plays only its entry window (bars 3–4, ending on the seam: it decays as the
 * window's own tail). The kick enters at bar 3 and stops after bar 6, halfway
 * through its cold pass (an exit render; the entry tail still rings).
 */
export const entryPasses = (): Scenario =>
  build('entry-passes', 'after an entry: the next full pass plays COLD with the entry tail over it, then CYCLIC; an entry-only run decays as its own tail; an exit during the cold pass', CATALOG, ['sc_a'], ({ v }) => [
    { op: 'set_variant_length', variantId: v(1), lengthBars: 12 },
    { op: 'set_layer_play', variantId: v(1), trackId: T('t_a_bass'), play: { mask: '001111111111' } },
    { op: 'set_layer_play', variantId: v(1), trackId: T('t_a_pad'), play: { mask: '001100000000' } },
    { op: 'set_layer_play', variantId: v(1), trackId: T('t_a_kick'), play: { mask: '001111000000' } },
  ]);

/**
 * One pass vs two (S-088 refinement): a 4-bar verse of a 4-bar loop — every
 * verse layer plays exactly ONE pass from silence and ends on its seam (its
 * decay is that pass's own tail) — then a 16-bar chorus of an 8-bar loop
 * (two passes: the steady-state TAIL sidecar).
 */
export const onePass = (): Scenario =>
  build('one-pass', 'a single full pass from silence ending on its seam decays as its own tail (entry@0); two passes keep the steady-state TAIL', CATALOG, ['sc_a', 'sc_b'], ({ v }) => [
    { op: 'set_variant_length', variantId: v(2), lengthBars: 16 },
  ]);

/**
 * Inside one pass (a SPAN render): a 16-bar chorus of an 8-bar loop. The lead
 * plays bars 3–6 (it starts AND stops inside one pass: one span [8, 24)); the
 * kick starts cold and exits at bar 5 (a span [0, 16)); the chords play bars
 * 1–12, exiting in their SECOND pass (the steady-state exit render).
 */
export const span = (): Scenario =>
  build('span', 'a run that starts and stops inside one pass plays one span render (window, then its own tail); an exit in a later pass keeps the steady-state exit render', CATALOG, ['sc_b'], ({ v }) => [
    { op: 'set_variant_length', variantId: v(1), lengthBars: 16 },
    { op: 'set_layer_play', variantId: v(1), trackId: T('t_b_lead'), play: { mask: '0011110000000000' } },
    { op: 'set_layer_play', variantId: v(1), trackId: T('t_b_kick'), play: { mask: '1111000000000000' } },
    { op: 'set_layer_play', variantId: v(1), trackId: T('t_b_chords'), play: { mask: '1111111111110000' } },
  ]);

/**
 * Audio layers ('exit-only', S-063c): an 8-bar verse of a 4-bar loop, lowered
 * with the bass and the pad marked as recordings (CatalogTrack.edgeRenders
 * 'exit-only'). The bass enters at bar 3 (a J14 entry: cold[8…]) and stops
 * after bar 6 (an exact exit render: its insert-FX tail). The pad plays bars
 * 2–3 — inside one pass, but a recording gets no span: a J14 entry plus an
 * exit render. The kick (full edge renders) plays the same bars: one span.
 */
export const exitOnly = (): Scenario =>
  build('exit-only', "audio layers ('exit-only'): J14 entries, exact exit renders; no span on a recording", CATALOG, ['sc_a'], ({ v }) => [
    { op: 'set_variant_length', variantId: v(1), lengthBars: 8 },
    { op: 'set_layer_play', variantId: v(1), trackId: T('t_a_bass'), play: { mask: '00111100' } },
    { op: 'set_layer_play', variantId: v(1), trackId: T('t_a_pad'), play: { mask: '01100000' } },
    { op: 'set_layer_play', variantId: v(1), trackId: T('t_a_kick'), play: { mask: '01100000' } },
  ], {
    lowerCatalog: {
      scenes: CATALOG.scenes,
      tracks: CATALOG.tracks.map((t) => (t.id === 't_a_bass' || t.id === 't_a_pad' ? { ...t, edgeRenders: 'exit-only' as const } : t)),
    },
  });

/**
 * Phase segments (S-098): an 8-bar verse of a 4-bar loop, then the chorus.
 * The kick has bars 1–2 pasted over bars 7–8 (a segment at bar 7: the run
 * splits there and plays loop bars 1–2 again). The bass has a segment that
 * CONTINUES its run (no split). a's pad carries on into the chorus as a guest
 * and jumps at the chorus's bar 3.
 */
export const phaseSegments = (): Scenario =>
  build('phase-segments', 'phase segments inside a section: a paste over bars 7–8 (the run splits), a segment that continues (no split), a guest run that jumps mid-section', CATALOG, ['sc_a', 'sc_b'], ({ v }) => [
    { op: 'set_variant_length', variantId: v(1), lengthBars: 8 },
    { op: 'set_layer_phase', variantId: v(1), trackId: T('t_a_kick'), phase: null, segments: [{ fromBar: 7, offsetBeats: 0 }] },
    { op: 'set_layer_phase', variantId: v(1), trackId: T('t_a_bass'), phase: null, segments: [{ fromBar: 5, offsetBeats: 0 }] },
    { op: 'set_layer_play', variantId: v(2), trackId: T('t_a_pad'), play: 'on' },
    { op: 'set_layer_phase', variantId: v(2), trackId: T('t_a_pad'), phase: null, segments: [{ fromBar: 3, offsetBeats: 12 }] },
  ]);

/**
 * Wave edits (S-102, contract 0.6.0): an 8-bar verse of a 4-bar loop, then
 * the chorus. Fades only (the legacy per-span path, with shapes): the kick
 * fades in LINEAR, the chorus lead out EXPONENTIAL, its chords in S-CURVE.
 * The run model: the bass has a gain envelope crossing the loop seam (beat
 * 12 → 20) under an S-CURVE fade out, with a stutter (bar 4) and a 2-bar
 * high-pass sweep (bars 5–6) riding the ramp; the pad's default fade in has a
 * stutter inside its run (a treatment in a faded run: no gain points, J22);
 * a's kick carries on into the chorus as a guest with its own envelope there
 * and an EXPONENTIAL fade out at its end.
 */
export const waveEdits = (): Scenario =>
  build('wave-edits', 'wave edits: every fade shape, a gain envelope across the loop seam under a fade, a treatment in a faded run, a guest envelope', CATALOG, ['sc_a', 'sc_b'], ({ v }) => [
    { op: 'set_variant_length', variantId: v(1), lengthBars: 8 },
    { op: 'set_layer_fade', variantId: v(1), trackId: T('t_a_kick'), fadeInBeats: 4, fadeInCurve: 'linear' },
    {
      op: 'set_layer_gain_envelope',
      variantId: v(1),
      trackId: T('t_a_bass'),
      points: [
        { beat: 12, db: 0 },
        { beat: 20, db: -12 },
        { beat: 26, db: -3 },
      ],
    },
    { op: 'set_layer_fade', variantId: v(1), trackId: T('t_a_bass'), fadeOutBeats: 8, fadeOutCurve: 'sCurve' },
    { op: 'set_treatment', variantId: v(1), trackId: T('t_a_bass'), treatment: { id: 'st2', type: 'stutter', bar: 4 } },
    { op: 'set_treatment', variantId: v(1), trackId: T('t_a_bass'), treatment: { id: 'hp1', type: 'hp_sweep', bar: 5, params: { bars: 2 } } },
    { op: 'set_layer_fade', variantId: v(1), trackId: T('t_a_pad'), fadeInBeats: 8 },
    { op: 'set_treatment', variantId: v(1), trackId: T('t_a_pad'), treatment: { id: 'st1', type: 'stutter', bar: 3 } },
    { op: 'set_layer_play', variantId: v(2), trackId: T('t_a_kick'), play: { mask: '11110000' } },
    {
      op: 'set_layer_gain_envelope',
      variantId: v(2),
      trackId: T('t_a_kick'),
      points: [
        { beat: 0, db: -6 },
        { beat: 16, db: 0 },
      ],
    },
    { op: 'set_layer_fade', variantId: v(2), trackId: T('t_a_kick'), fadeOutBeats: 4, fadeOutCurve: 'exponential' },
    { op: 'set_layer_fade', variantId: v(2), trackId: T('t_b_lead'), fadeOutBeats: 8, fadeOutCurve: 'exponential' },
    { op: 'set_layer_fade', variantId: v(2), trackId: T('t_b_chords'), fadeInBeats: 4, fadeInCurve: 'sCurve' },
  ]);

/**
 * Scene gains (S-270): a's kick-matched +2 dB on every a stem wherever it plays
 * (its kick as a guest in b, a fill on its kick), on top of a lane gain (bass
 * +1.5 → +3.5); b's −3.5 dB under a lane's −3 (chords → −6.5); c's hand-set
 * +1.2. Lowering folds them into each lane's gain_db — every renderer honours them.
 */
export const sceneGains = (): Scenario =>
  build('scene-gains', "scene gains: a +2 (its kick also a guest in b, a fill on it, a lane +1.5), b −3.5 under a lane −3, c +1.2 by hand", CATALOG, ['sc_a', 'sc_b', 'sc_c'], ({ v }) => [
    { op: 'set_layer_gain', variantId: v(1), trackId: T('t_a_bass'), gainDb: 1.5 },
    { op: 'set_treatment', variantId: v(1), trackId: T('t_a_kick'), treatment: { id: 'fill', type: 'fill_roll8', bar: 4 } },
    { op: 'set_layer_play', variantId: v(2), trackId: T('t_a_kick'), play: 'on' },
    { op: 'set_layer_gain', variantId: v(2), trackId: T('t_b_chords'), gainDb: -3 },
    {
      op: 'set_scene_gain',
      sceneId: S('sc_a'),
      gain: {
        gainDb: 2,
        source: 'kick-match',
        match: { basis: 'kick', measuredLufs: -14, targetLufs: -12, confidence: 0.9, headroomDb: 5, inputs: 'kp1:a', analysis: 'kp-1', at: '2026-10-06T12:00:00Z' },
      },
    },
    {
      op: 'set_scene_gain',
      sceneId: S('sc_b'),
      gain: {
        gainDb: -3.5,
        source: 'kick-match',
        match: { basis: 'kick', measuredLufs: -8.5, targetLufs: -12, confidence: 0.95, headroomDb: 0.5, inputs: 'kp1:b', analysis: 'kp-1', at: '2026-10-06T12:00:00Z' },
      },
    },
    { op: 'set_scene_gain', sceneId: S('sc_c'), gain: { gainDb: 1.2, source: 'manual' } },
  ]);

/**
 * Beat-resolution regions (S-373, contract 0.12.0), 4/4 at 113 bpm / 44.1 kHz
 * (a non-integer frames-per-beat): a verse, then a chorus and its copy. In
 * the chorus the lead ends on beat 2 of bar 4 (an exit inset, a span render
 * [0, 14)), the kick enters on beat 3 of bar 2 (an entry render at loop beat
 * 6) and ends on beat 3 of bar 8 (no carry-on into the copy: the copy's kick
 * enters cold), and the chords jump phase on beat 3 of bar 5 (a sub-bar
 * phase segment: two lanes, the second with an enter inset). In the copy the
 * lead loses beats 2–3 of bar 2 (a partial bar: two lanes) and has a clip
 * start at 6.2 (no audio effect).
 */
export const beats = (): Scenario =>
  build('beats', 'beat-resolution regions: exit and enter insets inside a pass, a sub-bar phase jump, a partial bar inside a run, a mid-bar end before a section boundary', CATALOG, ['sc_a', 'sc_b', 'sc_b'], ({ v }): Op[] => [
    { op: 'set_layer_play', variantId: v(2), trackId: T('t_b_lead'), play: { mask: '11110000' } },
    { op: 'set_layer_sub_bar', variantId: v(2), trackId: T('t_b_lead'), subBar: { play: { '4': '1100' } } },
    { op: 'set_layer_play', variantId: v(2), trackId: T('t_b_kick'), play: { mask: '01111111' } },
    { op: 'set_layer_sub_bar', variantId: v(2), trackId: T('t_b_kick'), subBar: { play: { '2': '0011', '8': '1110' } } },
    { op: 'set_layer_sub_bar', variantId: v(2), trackId: T('t_b_chords'), subBar: { phaseSegments: [{ fromBar: 5, atBeats: 2, offsetBeats: 0 }] } },
    { op: 'set_layer_sub_bar', variantId: v(3), trackId: T('t_b_lead'), subBar: { play: { '2': '1001' }, splits: [{ bar: 6, atBeats: 1 }] } },
  ], { bpm: 113, sampleRate: 44100 });

/**
 * Beat-resolution regions in 6/8 (S-373): a beat is an eighth (½ qn). Two
 * 4-bar jigs of a 2-bar loop; the fiddle enters on the 4th eighth of bar 2
 * and ends after the 4th eighth of bar 4 — a mid-bar end at the boundary, so
 * the second jig's fiddle enters cold on its downbeat.
 */
export const beats68 = (): Scenario =>
  build('beats-6-8', 'beat-resolution regions in 6/8: eighths as beats, enter and exit insets of half quarter notes', CATALOG_68, ['sc_d', 'sc_d'], ({ v }): Op[] => [
    { op: 'set_variant_length', variantId: v(1), lengthBars: 4 },
    { op: 'set_variant_length', variantId: v(2), lengthBars: 4 },
    { op: 'set_layer_play', variantId: v(1), trackId: T('t_d_fiddle'), play: { mask: '0111' } },
    { op: 'set_layer_sub_bar', variantId: v(1), trackId: T('t_d_fiddle'), subBar: { play: { '2': '000111', '4': '111100' } } },
  ]);


/**
 * Per-clip fades (S-381, contract 0.13.0), 4/4 at 113 bpm / 44.1 kHz: a
 * verse and a chorus. The verse kick plays two clips: the first on the
 * lane's fades (in 2, out 1), the second on its own (in ½ at its start
 * point, out 3 s-curve at the verse's end point, bar 5).
 * The verse bass is split at bar 3 with a fade at that split (out 2 on the
 * left clip, in 1 on the right): a real edge, its phase carried on. The pad
 * plays through into the chorus and fades in there (in 2 at a section start
 * it plays through). The chorus lead has a beat split at 5.3 that fades in
 * linearly (1½). The chorus kick's own clip names 'equalPower' over the
 * lane's s-curve; the chords' entry where no clip starts is inert.
 */
export const clipFades = (): Scenario =>
  build('clip-fades', "per-clip fades: a clip's own fades beside the lane's, faded clip edges inside the audio (a split, a beat split, a section start played through), an inert entry", CATALOG, ['sc_a', 'sc_b'], ({ v }): Op[] => [
    { op: 'set_layer_play', variantId: v(1), trackId: T('t_a_kick'), play: { mask: '1101' } },
    { op: 'set_layer_fade', variantId: v(1), trackId: T('t_a_kick'), fadeInBeats: 2, fadeOutBeats: 1 },
    { op: 'set_clip_fade', variantId: v(1), trackId: T('t_a_kick'), bar: 4, atBeats: 0, fadeInBeats: 0.5 },
    { op: 'set_clip_fade', variantId: v(1), trackId: T('t_a_kick'), bar: 5, atBeats: 0, fadeOutBeats: 3, fadeOutCurve: 'sCurve' },
    { op: 'set_layer_splits', variantId: v(1), trackId: T('t_a_bass'), splits: [3] },
    { op: 'set_clip_fade', variantId: v(1), trackId: T('t_a_bass'), bar: 3, atBeats: 0, fadeOutBeats: 2, fadeInBeats: 1 },
    { op: 'set_layer_play', variantId: v(2), trackId: T('t_a_pad'), play: { mask: '11000000' } },
    { op: 'set_clip_fade', variantId: v(2), trackId: T('t_a_pad'), bar: 1, atBeats: 0, fadeInBeats: 2 },
    { op: 'set_layer_sub_bar', variantId: v(2), trackId: T('t_b_lead'), subBar: { splits: [{ bar: 5, atBeats: 2 }] } },
    { op: 'set_clip_fade', variantId: v(2), trackId: T('t_b_lead'), bar: 5, atBeats: 2, fadeInBeats: 1.5, fadeInCurve: 'linear' },
    { op: 'set_layer_fade', variantId: v(2), trackId: T('t_b_kick'), fadeInBeats: 2, fadeInCurve: 'sCurve' },
    { op: 'set_clip_fade', variantId: v(2), trackId: T('t_b_kick'), bar: 1, atBeats: 0, fadeInCurve: 'equalPower' },
    { op: 'set_clip_fade', variantId: v(2), trackId: T('t_b_chords'), bar: 3, atBeats: 1, fadeInBeats: 4 },
  ], { bpm: 113, sampleRate: 44100 });

/**
 * Per-clip gain (S-381), 4/4 at 113 bpm / 44.1 kHz with the verse's scene
 * gain at +1.5 dB (folded on top): the verse kick's lane is at −3 dB, its
 * second clip at its own +2 dB; the verse bass is split at bar 3 with the
 * second clip at −6 dB (a gain edge inside the audio: two lanes, phase
 * carried on, no fades) and a stutter on bar 3 (it plays at its clip's
 * −6 dB); the chorus lead's clip names an explicit 0 dB over its lane's
 * −4 dB, and the chorus kick's clips agree on its lane's gain (no cut).
 */
export const clipGains = (): Scenario =>
  build('clip-gains', "per-clip gain: a clip's own level beside the lane's, a gain edge inside the audio, a treatment at its clip's level, an explicit 0 dB, the scene gain on top", CATALOG, ['sc_a', 'sc_b'], ({ v }): Op[] => [
    { op: 'set_scene_gain', sceneId: S('sc_a'), gain: { gainDb: 1.5, source: 'manual' } },
    { op: 'set_layer_play', variantId: v(1), trackId: T('t_a_kick'), play: { mask: '1101' } },
    { op: 'set_layer_gain', variantId: v(1), trackId: T('t_a_kick'), gainDb: -3 },
    { op: 'set_clip_gain', variantId: v(1), trackId: T('t_a_kick'), bar: 4, atBeats: 0, gainDb: 2 },
    { op: 'set_layer_splits', variantId: v(1), trackId: T('t_a_bass'), splits: [3] },
    { op: 'set_clip_gain', variantId: v(1), trackId: T('t_a_bass'), bar: 3, atBeats: 0, gainDb: -6 },
    { op: 'set_treatment', variantId: v(1), trackId: T('t_a_bass'), treatment: { id: 'tr-stutter', type: 'stutter', bar: 3 } },
    { op: 'set_layer_gain', variantId: v(2), trackId: T('t_b_lead'), gainDb: -4 },
    { op: 'set_clip_gain', variantId: v(2), trackId: T('t_b_lead'), bar: 1, atBeats: 0, gainDb: 0 },
    { op: 'set_layer_splits', variantId: v(2), trackId: T('t_b_kick'), splits: [5] },
    { op: 'set_layer_gain', variantId: v(2), trackId: T('t_b_kick'), gainDb: -2 },
    { op: 'set_clip_gain', variantId: v(2), trackId: T('t_b_kick'), bar: 5, atBeats: 0, gainDb: -2 },
  ], { bpm: 113, sampleRate: 44100 });

/**
 * Pickup bars (S-385, contract 0.14.0), 4/4 at 113 bpm / 44.1 kHz: three
 * pickup bars before an 8-bar chorus — its layers sounding at the downbeat
 * carry back from the song start (loop beat 20, its bar 6) — the kick's
 * fade-in moved to the song start, a clip's own level and the scene gain on
 * the pickup too, the lead entering later (silent in the pickup), and a guest
 * carried back in its own phase. Then the verse.
 */
export const pickupBars = (): Scenario =>
  build('pickup', 'pickup bars: the first section’s loop leads in from the song start, every layer at the downbeat in phase, fades and levels with it', CATALOG, ['sc_b', 'sc_a'], ({ v }): Op[] => [
    { op: 'set_pickup_bars', pickupBars: 3 },
    { op: 'set_layer_fade', variantId: v(1), trackId: T('t_b_kick'), fadeInBeats: 2 },
    { op: 'set_layer_play', variantId: v(1), trackId: T('t_b_lead'), play: { mask: '00111111' } },
    { op: 'set_clip_gain', variantId: v(1), trackId: T('t_b_chords'), bar: 1, atBeats: 0, gainDb: -4 },
    { op: 'set_scene_gain', sceneId: S('sc_b'), gain: { gainDb: 1, source: 'manual' } },
    { op: 'set_layer_play', variantId: v(1), trackId: T('t_a_pad'), play: 'on' },
    { op: 'set_layer_phase', variantId: v(1), trackId: T('t_a_pad'), phase: null, offsetBeats: 2 },
  ], { bpm: 113, sampleRate: 44100 });

export const SCENARIOS: Array<() => Scenario> = [
  paint,
  guestRun,
  copies,
  resize,
  mixedMeters,
  missingScene,
  long113One,
  long113Many,
  treatments,
  edges,
  entryPasses,
  onePass,
  span,
  exitOnly,
  phaseSegments,
  waveEdits,
  sceneGains,
  beats,
  beats68,
  clipFades,
  clipGains,
  pickupBars,
];

/** The instance order of a scenario doc (ids), for assertions. */
export const order = (doc: ArrangementDoc): string[] => orderedInstances(doc).map((i) => i.id);

export const sceneIds = (ids: string[]): SceneId[] => ids.map(S);
