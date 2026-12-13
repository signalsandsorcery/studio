/**
 * The arrangement export contract (S-309 / S-310, D-120): every semantic
 * export/SPEC.md states, proved through the REAL lowering, each written as a
 * standalone fixture (export/fixtures/semantics/<case>.json: the catalog, the
 * arrangement, what plays, the hashes — rewritten with UPDATE_GOLDEN=1); the
 * frame rule against planGeometry; the hash rule; and the example exports
 * against the JSON Schemas (ajv, 2020-12).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';

import {
  EXPORT_FEATURES,
  EXPORT_SCHEMA,
  EXPORT_SCHEMA_URL,
  EXPORT_VERSION,
  exportArrangementPayload,
  exportPickup,
  exportSchemaUrl,
  exportTimingPayload,
  type ArrangementExportV1,
  type ExportArrangementPayloadV1,
  type ExportTimingPayloadV1,
} from '../../export';
import { exportHarmonyPayload, exportLyricsPayload, exportScore, exportScorePayload, type LoopNote, type ScoreSceneHarmonyInput, type ScoreSectionInput } from '../../exportScore';
import { CONTRACT_VERSION } from '../../version';
import { validateDoc } from '../apply';
import { canonicalJson } from '../canonical';
import { planGeometry } from '../geometry';
import { lowerLiteral } from '../lower';
import { keyBetween } from '../order';
import { seedDoc } from '../seed';
import { asArrangementId, type ArrangementDoc, type InstanceId, type Op, type SceneCatalog, type SceneId, type TrackId, type VariantId } from '../types';
import { applyOk, sha256 } from './helpers';
import { CATALOG, SCENARIOS } from './scenarios';

const EXPORT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../export');
const S = (s: string) => s as SceneId;
const T = (s: string) => s as TrackId;
const V = (s: string) => s as VariantId;
const I = (s: string) => s as InstanceId;

function golden(rel: string, value: unknown): void {
  const file = resolve(EXPORT_DIR, rel);
  const json = `${JSON.stringify(value, null, 2)}\n`;
  if (process.env.UPDATE_GOLDEN === '1') {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, json);
  }
  expect(json, rel).toBe(readFileSync(file, 'utf8'));
}

const seeded = (order: string[]): ArrangementDoc => seedDoc(CATALOG, order as SceneId[], { arrangementId: asArrangementId('arr'), projectId: 'p' });
const build = (order: string[], ops: Op[] = []): ArrangementDoc => applyOk(seeded(order), ops, { catalog: CATALOG }).doc!;

interface Payloads {
  timing: ExportTimingPayloadV1;
  timingHash: string;
  arrangement: ExportArrangementPayloadV1;
  arrangementHash: string;
}
function payloads(doc: ArrangementDoc, bpm = 120, sampleRate = 48000, catalog: SceneCatalog = CATALOG): Payloads {
  const lowered = lowerLiteral(doc, catalog);
  const timing = exportTimingPayload({ lowered, bpm, sampleRate });
  const timingHash = sha256(canonicalJson(timing));
  const arrangement = exportArrangementPayload(lowered, timingHash);
  return { timing, timingHash, arrangement, arrangementHash: sha256(canonicalJson(arrangement)) };
}
const runsOf = (p: Payloads, layerId: string) => p.arrangement.layers.find((l) => l.layerId === layerId)?.runs ?? [];

/** Write a semantic case's fixture (catalog, doc, what plays, hashes) and return its payloads. */
function semanticCase(
  name: string,
  about: { rule: string; spec: string; misreading?: string },
  doc: ArrangementDoc,
  bpm = 120,
  sampleRate = 48000,
  catalog: SceneCatalog = CATALOG
): Payloads {
  expect(validateDoc(doc)).toEqual([]);
  const p = payloads(doc, bpm, sampleRate, catalog);
  golden(`fixtures/semantics/${name}.json`, { ...about, bpm, sampleRate, catalog, doc, expected: p });
  return p;
}

describe('the semantics SPEC.md states, through the real lowering', () => {
  it('pickup-bars-lead-in: two pickup bars before an 8-bar chorus play its bars 7 and 8, every layer in phase, then the chorus from its downbeat at bar 1', () => {
    const p = semanticCase(
      'pickup-bars-lead-in',
      {
        rule: "The song's pickup bars (song bars 0, -1 …) come before bar 1 and play the first section's loop up to its downbeat: every layer sounding at that downbeat enters at the song start, a pickup's worth of loop earlier, and carries straight on into the section. The section's own bars are unchanged; the song (frame 0) starts at the pickup.",
        spec: 'SPEC.md#pickup-bars',
        misreading: 'Bar 1 is the first heard bar, or the pickup is silence.',
      },
      build(['sc_b', 'sc_a'], [{ op: 'set_pickup_bars', pickupBars: 2 }])
    );
    // 8 beats of pickup at 120 bpm / 48 kHz = 192000 frames; the chorus starts there.
    expect(p.timing.pickup).toEqual({ bars: 2, meter: '4/4', lengthFrames: 192000 });
    expect(p.timing.sections[0]).toMatchObject({ id: 'arr:i1', startFrame: 192000 });
    // The chorus kick: loop beat 24 (its bar 7) at the song start, then the chorus from loop beat 0 at its downbeat.
    expect(runsOf(p, 't_b_kick').slice(0, 2)).toEqual([
      expect.objectContaining({ section: 'pickup', enterBar: 1, exitBar: null, offsetBeats: 24 }),
      expect.objectContaining({ section: 'arr:i1', enterBar: 1, offsetBeats: 0 }),
    ]);
  });

  it('guest-entry-without-play: a guest lane with no `play` is OFF (a lane is an entry only with play)', () => {
    // The verse kick has a lane in the chorus — a level, but no play.
    const p = semanticCase(
      'guest-entry-without-play',
      { rule: 'A guest layer\'s lane without `play` does not play: guests default to "off".', spec: 'SPEC.md#guest-entries', misreading: 'It plays (on).' },
      build(['sc_a', 'sc_b'], [{ op: 'set_layer_gain', variantId: V('arr:v2'), trackId: T('t_a_kick'), gainDb: -3 }])
    );
    expect(runsOf(p, 't_a_kick').map((r) => r.section)).toEqual(['arr:i1']);
  });

  it('guest-layers-play-only-through-an-entry: a guest plays only where its lane in the host section says so, read from its loop start', () => {
    const p = semanticCase(
      'guest-layers-play-only-through-an-entry',
      { rule: "A layer plays in another scene's section only through a lane there with `play` ('on' or a mask). Its loop reads from 0 where the run starts.", spec: 'SPEC.md#layers' },
      build(['sc_a', 'sc_b'], [{ op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('t_a_kick'), play: { mask: '00111100' } }])
    );
    expect(runsOf(p, 't_a_kick').filter((r) => r.section === 'arr:i2')).toEqual([expect.objectContaining({ enterBar: 3, exitBar: 7, offsetBeats: 0 })]);
    expect(runsOf(p, 't_a_bass').map((r) => r.section)).toEqual(['arr:i1']); // no lane in the chorus: silent there
  });

  it('untouched-home-layers-follow-newlayers: a home layer with no lane plays when the section\'s newLayers is "on", not when "off"', () => {
    const p = semanticCase(
      'untouched-home-layers-follow-newlayers',
      { rule: "A home layer with no lane (or no `play`) follows its section's `newLayers`: 'on' plays every bar, 'off' none.", spec: 'SPEC.md#layers' },
      build(['sc_a', 'sc_a'], [{ op: 'set_variant_new_layers', variantId: V('arr:v2'), newLayers: 'off' }])
    );
    for (const layer of ['t_a_kick', 't_a_bass', 't_a_pad']) expect(runsOf(p, layer).map((r) => r.section)).toEqual(['arr:i1']);
  });

  it('mask-one-char-per-bar: a mask is one character per bar of its section ("1" plays); another length is invalid', () => {
    const doc = build(['sc_a'], [{ op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_pad'), play: { mask: '1001' } }]);
    const p = semanticCase('mask-one-char-per-bar', { rule: "`play.mask` has exactly one character per bar of the section's variant: '1' plays the bar, '0' doesn't.", spec: 'SPEC.md#layers' }, doc);
    expect(runsOf(p, 't_a_pad').map((r) => [r.enterBar, r.exitBar])).toEqual([[1, 2], [4, null]]);
    const broken = JSON.parse(JSON.stringify(doc)) as ArrangementDoc;
    broken.variants[V('arr:v1')].layers[T('t_a_pad')]!.play = { mask: '10' };
    expect(validateDoc(broken)).toEqual(['variant arr:v1: layer t_a_pad mask is 2 bars, the variant 4']);
  });

  it('phase-segment-replaces-anchor: a phase segment SETS the loop position from its bar, replacing the anchor and phaseOffsetBeats', () => {
    // The chorus kick (8-bar loop = 32 beats), shifted 4 beats, with a segment at bar 5 reading from loop beat 0.
    const p = semanticCase(
      'phase-segment-replaces-anchor',
      {
        rule: 'From a segment\'s `fromBar` on, the loop read position at each downbeat is `offsetBeats` + (bar − fromBar) bars, wrapped to the loop — replacing the anchor rule AND `phaseOffsetBeats`. Before it, `phaseOffsetBeats` shifts the anchor.',
        spec: 'SPEC.md#loop-position',
        misreading: 'Each segment restarts the loop (at 0), or adds to phaseOffsetBeats.',
      },
      build(['sc_b'], [{ op: 'set_layer_phase', variantId: V('arr:v1'), trackId: T('t_b_kick'), phase: null, offsetBeats: 4, segments: [{ fromBar: 5, offsetBeats: 0 }] }])
    );
    expect(runsOf(p, 't_b_kick').map((r) => [r.enterBar, r.exitBar, r.offsetBeats])).toEqual([
      [1, 5, 4],
      [5, null, 0], // not 4 + 16 (the shifted anchor), not 0 + 4
    ]);
  });

  it('splits-have-no-audio-effect: clip boundaries change nothing that plays', () => {
    const plain = payloads(build(['sc_b']));
    const p = semanticCase(
      'splits-have-no-audio-effect',
      { rule: '`splits` are edit boundaries (selectable clips) only: lowering ignores them; no restart, no fade.', spec: 'SPEC.md#splits' },
      build(['sc_b'], [{ op: 'set_layer_splits', variantId: V('arr:v1'), trackId: T('t_b_lead'), splits: [3, 6] }])
    );
    expect(p.arrangement).toEqual(plain.arrangement);
    expect(p.arrangementHash).toBe(plain.arrangementHash);
  });

  it('fades-follow-runs-across-sections: fades belong to a RUN, which carries on across a section boundary', () => {
    // Two verse sections back to back, the kick on throughout. v1: in 2, out 4. v2: in 3, out 1 (s-curve).
    const p = semanticCase(
      'fades-follow-runs-across-sections',
      {
        rule: "A run is a layer's continuous on-bars, carrying on across section boundaries. Its fade-in is the fadeIn of the section where it starts; its fade-out the fadeOut of the section where it ends; none at the boundary. Curves: equalPower unless named.",
        spec: 'SPEC.md#fades',
        misreading: 'Fades apply per section (or per section-local run).',
      },
      build(['sc_a', 'sc_a'], [
        { op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInBeats: 2, fadeOutBeats: 4 },
        { op: 'set_layer_fade', variantId: V('arr:v2'), trackId: T('t_a_kick'), fadeInBeats: 3, fadeOutBeats: 1, fadeOutCurve: 'sCurve' },
      ])
    );
    expect(runsOf(p, 't_a_kick').map((r) => [r.section, r.fadeIn, r.fadeOut])).toEqual([
      ['arr:i1', { beats: 2, curve: 'equalPower' }, { beats: 0, curve: 'equalPower' }],
      ['arr:i2', { beats: 0, curve: 'equalPower' }, { beats: 1, curve: 'sCurve' }],
    ]);
  });

  it('gain-envelope-is-applied: the envelope sounds, on top of the lane gain and its scene gain', () => {
    const p = semanticCase(
      'gain-envelope-is-applied',
      {
        rule: "A lane's `gainEnvelope` is applied in the audio: dB points at section-local quarter notes, ADDED to the lane's gainDb (plus its scene's gain), linear in dB between points, held beyond the ends. It acts on the layer before its track fader and its panel bus effects.",
        spec: 'SPEC.md#gain',
        misreading: 'It is recorded, not applied.',
      },
      build(['sc_a'], [
        { op: 'set_layer_gain', variantId: V('arr:v1'), trackId: T('t_a_bass'), gainDb: -2 },
        { op: 'set_layer_gain_envelope', variantId: V('arr:v1'), trackId: T('t_a_bass'), points: [{ beat: 0, db: -6 }, { beat: 8, db: 0 }] },
        { op: 'set_scene_gain', sceneId: S('sc_a'), gain: { gainDb: 1, source: 'manual' } },
      ])
    );
    expect(runsOf(p, 't_a_bass')).toEqual([
      expect.objectContaining({ gainDb: -1, gainPoints: [{ beat: 0, db: -6 }, { beat: 8, db: 0 }, { beat: 16, db: 0 }] }),
    ]);
  });

  it('instance-order: sections play in (orderKey, id) order', () => {
    const doc0 = seeded(['sc_a', 'sc_b', 'sc_c']);
    const key = (id: string) => doc0.instances[I(id)].orderKey;
    const p = semanticCase(
      'instance-order',
      { rule: 'Sections play in ascending `orderKey` (code-unit order), ties broken by instance id.', spec: 'SPEC.md#sections' },
      build(['sc_a', 'sc_b', 'sc_c'], [
        { op: 'move_instance', instanceId: I('arr:i2'), orderKey: key('arr:i1') }, // a tie: by id
        { op: 'move_instance', instanceId: I('arr:i3'), orderKey: keyBetween(null, key('arr:i1')) }, // before everything
      ])
    );
    expect(p.timing.sections.map((s) => s.id)).toEqual(['arr:i3', 'arr:i1', 'arr:i2']);
  });

  it('mute-solo-silences: a muted (or not-soloed) layer is listed as silent; what it would play is unchanged', () => {
    const plain = payloads(build(['sc_a']));
    const p = semanticCase(
      'mute-solo-silences',
      { rule: "The arrangement's mute / solo silence whole layers (mute wins): `silent` lists them; their runs are as if audible.", spec: 'SPEC.md#mute-and-solo' },
      build(['sc_a'], [{ op: 'set_track_mute', trackId: T('t_a_bass'), muted: true }])
    );
    expect(p.arrangement.silent).toEqual(['t_a_bass']);
    expect(p.arrangement.layers).toEqual(plain.arrangement.layers);
    expect(p.arrangementHash).not.toBe(plain.arrangementHash);
  });

  it('alternatives-play-one-take-per-section: one unit of a group per section, by position or picked; the rest rest', () => {
    // The verse gains two takes (a group); three verses; the third picks take 1.
    const takes: SceneCatalog = {
      ...CATALOG,
      tracks: [
        ...CATALOG.tracks,
        { id: T('t_a_take1'), homeSceneId: S('sc_a'), name: 'take1', role: 'vocals', altGroupId: 'g_takes', altOrder: 0 },
        { id: T('t_a_take2'), homeSceneId: S('sc_a'), name: 'take2', role: 'vocals', altGroupId: 'g_takes', altOrder: 1 },
      ],
    };
    const doc = applyOk(seeded(['sc_a', 'sc_a', 'sc_a']), [{ op: 'set_instance_alt_pick', instanceId: I('arr:i3'), groupId: 'g_takes', order: 0 }], { catalog: takes }).doc!;
    const p = semanticCase(
      'alternatives-play-one-take-per-section',
      {
        rule: "Tracks sharing a catalog `altGroupId` are alternatives; tracks sharing an `altOrder` one unit. One unit plays per section of the scene: the section's `altPicks` pick when it exists, else unit (k − 1) mod n for the scene's k-th section. The rest are silent there.",
        spec: 'SPEC.md#alternatives-takes',
        misreading: 'Every take (or fill) plays in every section.',
      },
      doc,
      120,
      48000,
      takes
    );
    expect([runsOf(p, 't_a_take1').map((r) => r.section), runsOf(p, 't_a_take2').map((r) => r.section)]).toEqual([['arr:i1', 'arr:i3'], ['arr:i2']]);
  });

  it('timing-frames: frame = floor(beat × 60 × sampleRate / bpm + ½) from the song start — 89 bpm, 4/4 and 3/4 sections', () => {
    const p = semanticCase(
      'timing-frames',
      {
        rule: 'Every frame number is at the export\'s `sampleRate`: frame(beat) = floor(beat × 60 × sampleRate / bpm + 0.5), beats = quarter notes from the song start; a section\'s lengthFrames = frame(its end) − frame(its start).',
        spec: 'SPEC.md#timing',
      },
      build(['sc_a', 'sc_c', 'sc_b', 'sc_c']),
      89,
      48000
    );
    const frameOf = (beat: number) => Math.floor((beat * 60 * 48000) / 89 + 0.5);
    let beat = 0;
    for (const section of p.timing.sections) {
      const qpb = section.meter === '3/4' ? 3 : 4;
      expect([section.startFrame, section.lengthFrames]).toEqual([frameOf(beat), frameOf(beat + section.lengthBars * qpb) - frameOf(beat)]);
      beat += section.lengthBars * qpb;
    }
    expect(p.timing.endFrame).toBe(frameOf(beat));
  });
});

describe('the payloads', () => {
  it("section frames equal planGeometry's (the export's own instance frames) on every literal scenario, at several tempos and rates", () => {
    let checked = 0;
    for (const make of SCENARIOS) {
      const scenario = make();
      const lowered = lowerLiteral(scenario.doc, scenario.lowerCatalog);
      for (const [bpm, sampleRate] of [[120, 48000], [89, 48000], [133.33, 44100], [97.5, 96000]] as const) {
        const geometry = planGeometry(lowered, scenario.lowerCatalog, { bpm, sampleRate });
        const timing = exportTimingPayload({ lowered, bpm, sampleRate });
        expect(timing.sections.map((s) => [s.id, s.startFrame, s.lengthFrames])).toEqual(geometry.blocks.map((b) => [b.blockId, b.startFrame, b.lengthFrames]));
        expect(timing.endFrame).toBe(geometry.totalFrames);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(20);
  });

  it('labels: the lowered label by default ("<scene name> <ordinal>"), or the ones the export writes', () => {
    const lowered = lowerLiteral(seeded(['sc_a', 'sc_a']), CATALOG);
    expect(exportTimingPayload({ lowered, bpm: 120, sampleRate: 48000 }).sections.map((s) => s.label)).toEqual(['verse 1', 'verse 2']);
    expect(exportTimingPayload({ lowered, bpm: 120, sampleRate: 48000, labels: { 'arr:i2': 'Drop' } }).sections.map((s) => s.label)).toEqual(['verse 1', 'Drop']);
  });

  it('what each hash notices: a relabel moves both; a fade moves only the arrangement hash; a re-master (same doc) neither', () => {
    const base = payloads(build(['sc_a', 'sc_b']));
    const relabelled = payloads(build(['sc_a', 'sc_b'], [{ op: 'set_instance_label', instanceId: I('arr:i2'), label: 'Drop' }]));
    const faded = payloads(build(['sc_a', 'sc_b'], [{ op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_pad'), fadeInBeats: 4 }]));
    expect([relabelled.timingHash !== base.timingHash, relabelled.arrangementHash !== base.arrangementHash]).toEqual([true, true]);
    expect([faded.timingHash === base.timingHash, faded.arrangementHash !== base.arrangementHash]).toEqual([true, true]);
    expect(payloads(build(['sc_a', 'sc_b']))).toEqual(base);
    // The arrangement payload embeds the timing hash: a timing change always moves both.
    expect(base.arrangement.timingHash).toBe(base.timingHash);
  });

  it('the hash is SHA-256 of the canonical JSON: keys sorted at every level, no whitespace', () => {
    const p = payloads(build(['sc_a']));
    expect(canonicalJson(p.timing)).toBe(
      '{"bpm":120,"endFrame":384000,"sampleRate":48000,"sections":[{"id":"arr:i1","label":"verse 1","lengthBars":4,"lengthFrames":384000,"meter":"4/4","startFrame":0}],"v":1}'
    );
    expect(p.timingHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

// ---------------------------------------------------------------------------
// Example exports and the schemas
// ---------------------------------------------------------------------------

const SCHEMAS = {
  '1.0.0': JSON.parse(readFileSync(resolve(EXPORT_DIR, 'schema/sas-arrangement-export.v1.0.schema.json'), 'utf8')),
  '1.1.0': JSON.parse(readFileSync(resolve(EXPORT_DIR, 'schema/sas-arrangement-export.v1.1.schema.json'), 'utf8')),
  '1.2.0': JSON.parse(readFileSync(resolve(EXPORT_DIR, 'schema/sas-arrangement-export.v1.2.schema.json'), 'utf8')),
  '1.3.0': JSON.parse(readFileSync(resolve(EXPORT_DIR, 'schema/sas-arrangement-export.v1.3.schema.json'), 'utf8')),
  '1.4.0': JSON.parse(readFileSync(resolve(EXPORT_DIR, 'schema/sas-arrangement-export.v1.4.schema.json'), 'utf8')),
  '1.5.0': JSON.parse(readFileSync(resolve(EXPORT_DIR, 'schema/sas-arrangement-export.v1.5.schema.json'), 'utf8')),
};
type SchemaVersion = keyof typeof SCHEMAS;
function validator(version: SchemaVersion) {
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  addFormats(ajv);
  return ajv.compile(SCHEMAS[version]);
}
const errorsOf = (version: SchemaVersion, value: unknown): string[] => {
  const validate = validator(version);
  return validate(value) ? [] : (validate.errors ?? []).map((e) => `${e.instancePath} ${e.message}`);
};

const HEX = (seed: string) => sha256(seed);
const HOME = '/Users/example';
/** The 1.2 example's layer MIDI (its loops' notes, as the project stores them) and roles. */
const qn = (beats: number, pitch: number, velocity = 100, step = 1, duration = 0.25): LoopNote[] =>
  Array.from({ length: Math.floor(beats / step) }, (_, k) => ({ startTime: k * step, duration, pitch, velocity }));
const EXAMPLE_TRACKS = {
  t_a_kick: { role: 'kicks', notes: qn(16, 36) },
  t_a_bass: { role: 'bass', notes: [0, 3, 6, 8, 11, 14].map((b, k) => ({ startTime: b, duration: 1.5, pitch: [40, 40, 43, 45, 45, 47][k], velocity: 96 })) },
  t_a_pad: { role: 'pads', notes: [0, 8].flatMap((b) => [60, 64, 67].map((pitch) => ({ startTime: b, duration: 8, pitch, velocity: 72 }))) },
  t_b_kick: { role: 'drums', notes: [...qn(32, 36), ...qn(32, 38, 90, 2).map((n) => ({ ...n, startTime: n.startTime + 1 })), ...qn(32, 42, 70, 0.5, 0.125)] },
  t_b_lead: { role: 'lead', notes: [0, 1.5, 3, 4.5, 6].map((b, k) => ({ startTime: b, duration: 1, pitch: [72, 74, 76, 79, 76][k], velocity: 100 })) },
  t_b_chords: { role: 'chords', notes: [0, 8, 16, 24].flatMap((b, k) => [[57, 60, 64], [53, 57, 60], [55, 59, 62], [52, 55, 59]][k].map((pitch) => ({ startTime: b, duration: 7.5, pitch, velocity: 80 }))) },
  t_c_perc: { role: 'perc' },
  t_c_bell: { role: 'keys', notes: [{ startTime: 0, duration: 3, pitch: 84, velocity: 64 }, { startTime: 6, duration: 3, pitch: 81, velocity: 64 }] },
};

/** The 1.4 example's words (S-409), per instance id, as the host passes them from the song's lyric document: an instrumental bridge. */
const EXAMPLE_LYRICS: Record<string, ScoreSectionInput> = {
  'arr:i1': { role: 'verse', lyrics: ['Lights come on along the river', 'Every window holds a name', 'I keep walking toward the morning', 'Nothing here will stay the same'] },
  'arr:i2': { role: 'chorus', lyrics: ['So let it rise, let it rise', 'Over the roofs and the wires', 'Let it rise'] },
  'arr:i3': { role: 'bridge', lyrics: [] },
};

/**
 * The 1.5 example's scene harmony (1.5.0), as the host passes it: the verse and the chorus are in C major and plan
 * their chords (the chorus's match its chords layer's notes); the bridge has no plan, so its key and chords are unknown.
 */
const EXAMPLE_HARMONY: Record<string, ScoreSceneHarmonyInput> = {
  sc_a: {
    key: { tonic: 'C', mode: 'major' },
    chords: [
      { startQn: 0, endQn: 8, root: 'C', quality: 'maj', symbol: 'C', pitchClasses: [0, 4, 7] },
      { startQn: 8, endQn: 16, root: 'E', quality: 'min', symbol: 'Em', pitchClasses: [4, 7, 11] },
    ],
  },
  sc_b: {
    key: { tonic: 'C', mode: 'major' },
    chords: [
      { startQn: 0, endQn: 8, root: 'A', quality: 'min', symbol: 'Am', pitchClasses: [9, 0, 4] },
      { startQn: 8, endQn: 16, root: 'F', quality: 'maj', symbol: 'F', pitchClasses: [5, 9, 0] },
      { startQn: 16, endQn: 24, root: 'G', quality: 'maj', symbol: 'G', pitchClasses: [7, 11, 2] },
      { startQn: 24, endQn: 32, root: 'E', quality: 'min', symbol: 'Em', pitchClasses: [4, 7, 11] },
    ],
  },
};

/** An export of the seeded verse / chorus / bridge arrangement at 120 bpm, as the app writes it. */
function exampleExport(version: SchemaVersion, opts: { pathFree?: boolean; masterRate?: number } = {}): ArrangementExportV1 {
  const v13 = version === '1.3.0';
  // The 1.4 example carries the song's words (S-409) on the score's sections.
  const v14 = version === '1.4.0' || version === '1.5.0';
  // The 1.5 example also carries the scenes' harmony (1.5.0) and says what its writer supports.
  const v15 = version === '1.5.0';
  // The 1.3 example starts on two pickup bars (S-385): the verse's last two bars lead in to its downbeat.
  const doc = v13 ? build(['sc_a', 'sc_b', 'sc_c'], [{ op: 'set_pickup_bars', pickupBars: 2 }]) : seeded(['sc_a', 'sc_b', 'sc_c']);
  const p = payloads(doc);
  const pickup = v13 ? exportPickup(lowerLiteral(doc, CATALOG), 120, 48000) : undefined;
  const sampleRate = 48000;
  const masterRate = opts.masterRate ?? sampleRate;
  const folder = `${HOME}/Music/Signals & Sorcery Exports/Example Song 2026-10-10 1412`;
  const endFrames = p.timing.endFrame + 96000; // a 2 s tail
  const masterFrames = Math.round((endFrames * masterRate) / sampleRate);
  const v11 = version !== '1.0.0';
  const v12 = v11 && version !== '1.1.0';
  const pathFree = v11 && opts.pathFree === true;
  const masterName = `Example Song - Master (Streaming -14 LUFS, 24-bit${masterRate !== sampleRate ? `, ${masterRate / 1000} kHz` : ''}).wav`;
  const side = (path: string, rate: number, format: 'pcm' | 'float', bits: number, lufs: number, tp: number) => ({
    ...(pathFree ? {} : { path }),
    integratedLufs: lufs,
    lra: 6.2,
    truePeakDbtp: tp,
    samplePeakDbfs: tp - 0.4,
    plrDb: 9.1,
    durationS: endFrames / sampleRate,
    sampleRate: rate,
    channels: 2,
    bitDepth: bits,
    sampleFormat: format,
  });
  const out: ArrangementExportV1 = {
    ...(v11 ? { $schema: exportSchemaUrl(version), exportVersion: version, exportId: '6f1d3a52-8c4e-4b7a-9f0e-2d5c7b8a1e34' } : {}),
    schema: EXPORT_SCHEMA,
    renderedAt: '2026-10-10T19:12:41.512Z',
    project: { id: 'b7e2c9d4-1f3a-4e6b-8c5d-0a9f8e7d6c5b', name: 'Example Song', bpm: 120 },
    arrangement: {
      id: 'arr',
      name: 'Example Song',
      planId: '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f',
      instances: p.timing.sections.map((s) => ({ instanceId: s.id, label: s.label, startFrame: s.startFrame, lengthFrames: s.lengthFrames })),
      ...(v11 ? { revision: { seq: 41, docHash: sha256(canonicalJson(doc)) }, endFrame: p.timing.endFrame } : {}),
      ...(pickup ? { pickup } : {}),
    },
    contractVersion: CONTRACT_VERSION,
    ...(v11 ? { timingHash: p.timingHash, arrangementHash: p.arrangementHash } : {}),
    ...(v12 ? scoreOf(doc, p.timingHash, v14 ? EXAMPLE_LYRICS : undefined, v15 ? EXAMPLE_HARMONY : undefined) : {}),
    ...(v15 ? { exporter: { name: 'signals-and-sorcery', version: '1.9.0', writes: [...EXPORT_FEATURES] } } : {}),
    engine: { sha256: HEX('engine') },
    sampleRate,
    lengthSeconds: endFrames / sampleRate,
    options: {
      ...(pathFree ? {} : { destination: `${HOME}/Music/Signals & Sorcery Exports` }),
      name: 'Example Song',
      mix: false,
      master: true,
      stems: true,
      editableStems: false,
      ableton: false,
      preset: 'streaming',
      masterBitDepth: 24,
      stemBitDepth: 32,
      ...(masterRate !== sampleRate ? { sampleRate: masterRate as 44100 } : {}),
      renderStale: true,
      ...(v11 ? { pathFree } : {}),
      ...(v12 ? { score: true, scoreNotes: true } : {}),
    },
    name: 'Example Song',
    tail: { mode: 'auto', capSeconds: 10, floorDbfs: -90 },
    files: [
      {
        kind: 'stem',
        label: 'Kick (verse)',
        file: 'Stems/01 Kick (verse).wav',
        sha256: HEX('stem-kick'),
        frames: endFrames,
        sampleRate,
        bitDepth: 32,
        peakDbfs: -3.21,
        ...(v11 ? { layerIds: ['t_a_kick'], startFrame: 0, latencyMs: 0 } : {}),
      },
      {
        kind: 'stem',
        label: 'Drums',
        file: 'Stems/02 Drums.wav',
        sha256: HEX('stem-drums'),
        frames: endFrames,
        sampleRate,
        bitDepth: 32,
        peakDbfs: -1.87,
        ...(v11 ? { layerIds: ['t_b_kick', 't_c_perc'], startFrame: 0, latencyMs: 0 } : {}),
      },
      {
        kind: 'master',
        label: 'Master',
        file: masterName,
        sha256: HEX('master'),
        frames: masterFrames,
        sampleRate: masterRate,
        bitDepth: 24,
        peakDbfs: -1.12,
        ...(v11 ? { startFrame: 0, latencyMs: 0 } : {}),
      },
    ],
    master: {
      elapsedMs: 1840,
      input: side(masterRate !== sampleRate ? `${folder}/.mix-${masterRate}.wav` : `${folder}/Example Song - Mix (32f).wav`, masterRate, 'float', 32, -17.4, -2.9),
      output: side(`${folder}/${masterName}`, masterRate, 'pcm', 24, -14.0, -1.0),
      applied: {
        targetLufs: -14,
        ceilingDbtp: -1,
        preGainDb: 3.4,
        trimDb: 0,
        maxGainReductionDb: 1.6,
        meanGainReductionDb: 0.3,
        limitingTimePct: 4.2,
        iterations: 2,
        oversampling: 4,
        dither: 'tpdf',
        seed: 1,
        releaseMode: 'auto',
        releaseMs: 120,
        lookaheadMs: 2,
      },
      warnings: [],
      preset: 'Streaming',
      resampled: masterRate !== sampleRate ? { fromRate: sampleRate, toRate: masterRate, resampler: 'libsamplerate SRC_SINC_BEST_QUALITY' } : null,
    },
    nullTest: {
      frames: endFrames,
      residualPeakDbfs: -98.4,
      residualRelativeDb: -121.7,
      mixPeakDbfs: -0.9,
      pass: true,
      thresholdDb: -60,
      mismatches: [],
    },
    monoContent: false,
    buses: [{ busKey: 'scene-uuid|drums', fx: [{ name: 'Compressor', pluginId: 'example.vst3.compressor', enabled: true, version: '1.2.0' }] }],
    abletonBundle: null,
    staleStemsRendered: 0,
    warnings: [],
  };
  return out;
}

/** The 1.2 example's score and its hash, as the app writes them. */
function scoreOf(
  doc: ArrangementDoc,
  timingHash: string,
  sections?: Record<string, ScoreSectionInput>,
  scenes?: Record<string, ScoreSceneHarmonyInput>
): Pick<ArrangementExportV1, 'score' | 'scoreHash' | 'lyricsHash' | 'harmonyHash'> {
  const score = exportScore({ lowered: lowerLiteral(doc, CATALOG), catalog: CATALOG, bpm: 120, sampleRate: 48000, tracks: EXAMPLE_TRACKS, notes: true, sections, scenes });
  const lyrics = exportLyricsPayload(score);
  const harmony = exportHarmonyPayload(score);
  return {
    scoreHash: sha256(canonicalJson(exportScorePayload(score, timingHash))),
    ...(lyrics ? { lyricsHash: sha256(canonicalJson(lyrics)) } : {}),
    ...(harmony ? { harmonyHash: sha256(canonicalJson(harmony)) } : {}),
    score,
  };
}

describe('the schemas and the example exports', () => {
  it('the committed schemas are what export/schema/schemas.mjs builds; their $id is the exact-version URL', async () => {
    const { buildSchema, buildAliasSchema, LATEST_V1 } = (await import(resolve(EXPORT_DIR, 'schema/schemas.mjs'))) as {
      buildSchema: (v: string) => unknown;
      buildAliasSchema: () => { $id: string };
      LATEST_V1: string;
    };
    // The v1 alias: the latest 1.x, under …/v1/schema.json.
    const alias = JSON.parse(readFileSync(resolve(EXPORT_DIR, 'schema/sas-arrangement-export.v1.schema.json'), 'utf8')) as Record<string, unknown>;
    expect(alias).toEqual(buildAliasSchema());
    expect([LATEST_V1, alias.$id]).toEqual([EXPORT_VERSION, 'https://signalsandsorcery.com/contract/arrangement-export/v1/schema.json']);
    expect({ ...alias, $id: undefined, title: undefined }).toEqual({ ...SCHEMAS['1.5.0'], $id: undefined, title: undefined });
    expect(SCHEMAS['1.0.0']).toEqual(buildSchema('1.0.0'));
    expect(SCHEMAS['1.1.0']).toEqual(buildSchema('1.1.0'));
    expect(SCHEMAS['1.2.0']).toEqual(buildSchema('1.2.0'));
    expect(SCHEMAS['1.3.0']).toEqual(buildSchema('1.3.0'));
    expect(SCHEMAS['1.4.0']).toEqual(buildSchema('1.4.0'));
    expect(SCHEMAS['1.5.0']).toEqual(buildSchema('1.5.0'));
    expect(SCHEMAS['1.5.0'].$id).toBe(EXPORT_SCHEMA_URL);
    expect([EXPORT_VERSION, EXPORT_SCHEMA_URL]).toEqual(['1.5.0', 'https://signalsandsorcery.com/contract/arrangement-export/1.5.0/schema.json']);
  });

  it('every example validates against the schema it declares; each version is valid under the next (a minor only adds)', () => {
    const examples: Array<[string, ArrangementExportV1, SchemaVersion]> = [
      ['examples/export-1.0.0.json', exampleExport('1.0.0'), '1.0.0'],
      ['examples/export-1.1.0.json', exampleExport('1.1.0'), '1.1.0'],
      ['examples/export-1.1.0-path-free-44k-master.json', exampleExport('1.1.0', { pathFree: true, masterRate: 44100 }), '1.1.0'],
      ['examples/export-1.2.0-score.json', exampleExport('1.2.0'), '1.2.0'],
      ['examples/export-1.3.0-pickup.json', exampleExport('1.3.0'), '1.3.0'],
      ['examples/export-1.4.0-lyrics.json', exampleExport('1.4.0'), '1.4.0'],
      ['examples/export-1.5.0-harmony.json', exampleExport('1.5.0'), '1.5.0'],
    ];
    for (const [rel, value, version] of examples) {
      golden(`fixtures/${rel}`, value);
      expect([rel, errorsOf(version, value)]).toEqual([rel, []]);
    }
    expect(errorsOf('1.1.0', exampleExport('1.0.0'))).toEqual([]);
    expect(errorsOf('1.2.0', exampleExport('1.1.0'))).toEqual([]);
    expect(errorsOf('1.2.0', exampleExport('1.0.0'))).toEqual([]); // so the v1 alias (the latest 1.x) takes every 1.x file
    expect(errorsOf('1.1.0', exampleExport('1.2.0'))).toEqual([]); // a 1.1 reader just ignores the score
    expect(errorsOf('1.3.0', exampleExport('1.2.0'))).toEqual([]);
    expect(errorsOf('1.3.0', exampleExport('1.1.0'))).toEqual([]);
    expect(errorsOf('1.3.0', exampleExport('1.0.0'))).toEqual([]);
    // A 1.2 schema refuses the pickup's song bars (0, −1): a file with a pickup says 1.3.
    expect(errorsOf('1.2.0', exampleExport('1.3.0')).length).toBeGreaterThan(0);
    for (const older of ['1.0.0', '1.1.0', '1.2.0', '1.3.0'] as const) expect([older, errorsOf('1.4.0', exampleExport(older))]).toEqual([older, []]);
    // The words are optional fields: a 1.3 (or 1.2) reader just ignores them.
    expect(errorsOf('1.3.0', exampleExport('1.4.0'))).toEqual([]);
    expect(errorsOf('1.2.0', exampleExport('1.4.0'))).toEqual([]);
    // The harmony and the exporter block are optional fields too: every older file is a valid 1.5 file, and a 1.4 reader ignores them.
    for (const older of ['1.0.0', '1.1.0', '1.2.0', '1.3.0', '1.4.0'] as const) expect([older, errorsOf('1.5.0', exampleExport(older))]).toEqual([older, []]);
    expect(errorsOf('1.4.0', exampleExport('1.5.0'))).toEqual([]);
  });

  it('the 1.5 example: the chords follow each scene\'s plan, the bridge is unknown, the key is partial; harmonyHash is its payload\'s; the exporter says what it writes', () => {
    const value = exampleExport('1.5.0');
    const h = value.score!.harmony!;
    expect([h.source, h.keyStatus, h.key, h.tuning]).toEqual(['scene-chords', 'partial', { tonic: 'C', mode: 'major' }, { a4Hz: 440, status: 'assumed' }]);
    expect(h.keyMap.map((k) => [k.bar, k.key?.tonic ?? null])).toEqual([
      [1, 'C'],
      [13, null],
    ]);
    expect(h.chords.map((c) => [c.bar, c.symbol])).toEqual([
      [1, 'C'],
      [3, 'Em'],
      [5, 'Am'],
      [7, 'F'],
      [9, 'G'],
      [11, 'Em'],
      [13, null],
    ]);
    expect(value.harmonyHash).toBe(sha256(canonicalJson(exportHarmonyPayload(value.score!))));
    expect(value.exporter!.writes).toEqual([...EXPORT_FEATURES]);
    // The harmony is not timing and not what plays: the 1.4 example's hashes stand.
    const before = exampleExport('1.4.0');
    expect([value.timingHash, value.arrangementHash, value.scoreHash, value.lyricsHash]).toEqual([before.timingHash, before.arrangementHash, before.scoreHash, before.lyricsHash]);
    const bad = JSON.parse(JSON.stringify(value)) as { score: { harmony: { chords: Array<{ pitchClasses: unknown }>; keyStatus: unknown } } };
    bad.score.harmony.chords[0].pitchClasses = [12];
    expect(errorsOf('1.5.0', bad).length).toBeGreaterThan(0);
    const badStatus = JSON.parse(JSON.stringify(value)) as typeof bad;
    badStatus.score.harmony.keyStatus = 'maybe';
    expect(errorsOf('1.5.0', badStatus).length).toBeGreaterThan(0);
  });

  it('the 1.4 example: every section carries its words (the instrumental bridge none), its role; lyricsHash is its payload\'s; a 1.4 schema refuses an empty role or lines that are not text', () => {
    const value = exampleExport('1.4.0');
    expect(value.score!.sections.map((s) => [s.role, s.lyrics?.lines.length])).toEqual([
      ['verse', 4],
      ['chorus', 3],
      ['bridge', 0],
    ]);
    expect(value.lyricsHash).toBe(sha256(canonicalJson(exportLyricsPayload(value.score!))));
    // The words are not timing and not what plays: the timing and arrangement hashes are the 1.2 example's.
    const plain = exampleExport('1.2.0');
    expect([value.timingHash, value.arrangementHash]).toEqual([plain.timingHash, plain.arrangementHash]);
    expect(plain.lyricsHash).toBeUndefined();
    const emptyRole = JSON.parse(JSON.stringify(value)) as ArrangementExportV1;
    emptyRole.score!.sections[0].role = '';
    expect(errorsOf('1.4.0', emptyRole).length).toBeGreaterThan(0);
    const notText = JSON.parse(JSON.stringify(value)) as { score: { sections: Array<{ lyrics: { lines: unknown[] } }> } };
    notText.score.sections[0].lyrics.lines[0] = 7;
    expect(errorsOf('1.4.0', notText).length).toBeGreaterThan(0);
  });

  it('the 1.2 example agrees with its arrangement: its score is what exportScore gives, scoreHash its payload\'s', () => {
    const value = exampleExport('1.2.0');
    const doc = seeded(['sc_a', 'sc_b', 'sc_c']);
    const p = payloads(doc);
    expect(value.score!.sections.map((s) => s.instanceId)).toEqual(value.arrangement.instances.map((i) => i.instanceId));
    expect(value.scoreHash).toBe(sha256(canonicalJson(exportScorePayload(value.score!, p.timingHash))));
    const last = value.score!.bars[value.score!.bars.length - 1];
    expect(last.startFrame + last.lengthFrames).toBe(value.arrangement.endFrame);
  });

  it('a 1.1 example agrees with its arrangement: instances, endFrame and both hashes are what the builders give', () => {
    const value = exampleExport('1.1.0');
    const p = payloads(seeded(['sc_a', 'sc_b', 'sc_c']));
    expect(value.arrangement.instances.map((i) => [i.instanceId, i.startFrame, i.lengthFrames])).toEqual(p.timing.sections.map((s) => [s.id, s.startFrame, s.lengthFrames]));
    expect([value.arrangement.endFrame, value.timingHash, value.arrangementHash]).toEqual([p.timing.endFrame, p.timingHash, p.arrangementHash]);
  });

  it('the path-free example carries no absolute path anywhere', () => {
    const text = JSON.stringify(exampleExport('1.1.0', { pathFree: true, masterRate: 44100 }));
    expect(text.includes(HOME)).toBe(false);
    expect(text.includes('"destination"')).toBe(false);
  });

  it('the schemas refuse what a producer must never write', () => {
    const base = exampleExport('1.1.0');
    const bad = (mutate: (e: ArrangementExportV1) => void) => {
      const e = JSON.parse(JSON.stringify(base)) as ArrangementExportV1;
      mutate(e);
      return errorsOf('1.1.0', e).length > 0;
    };
    expect(bad((e) => ((e as unknown as Record<string, unknown>).schema = 'sas-arrangement-export/2'))).toBe(true);
    expect(bad((e) => delete (e as Partial<ArrangementExportV1>).sampleRate)).toBe(true);
    expect(bad((e) => (e.files[0].startFrame = 128))).toBe(true);
    expect(bad((e) => (e.timingHash = 'not-a-hash'))).toBe(true);
    expect(bad((e) => (e.exportVersion = '2.0.0'))).toBe(true);
    expect(bad((e) => (e.arrangement.instances[0].startFrame = 1.5))).toBe(true);
    // A newer minor's field is fine: readers ignore what they don't know.
    expect(bad((e) => ((e as unknown as Record<string, unknown>).futureField = { bars: [] }))).toBe(false);
    // 1.0 requires the paths a 1.1 path-free export leaves out.
    const pathFree = exampleExport('1.1.0', { pathFree: true });
    expect(errorsOf('1.0.0', pathFree).length).toBeGreaterThan(0);
  });

  it('the 1.2 schema refuses a malformed score', () => {
    const base = exampleExport('1.2.0');
    const bad = (mutate: (e: ArrangementExportV1) => void) => {
      const e = JSON.parse(JSON.stringify(base)) as ArrangementExportV1;
      mutate(e);
      return errorsOf('1.2.0', e).length > 0;
    };
    const kick = (e: ArrangementExportV1) => e.score!.layers.find((l) => l.layerId === 't_a_kick')!;
    expect(bad(() => undefined)).toBe(false);
    expect(bad((e) => (kick(e).notes![0][1] = 128))).toBe(true);
    expect(bad((e) => (kick(e).notes![0][2] = 0))).toBe(true);
    expect(bad((e) => (kick(e).notes![0] = [0, 36, 100] as unknown as [number, number, number, number]))).toBe(true);
    expect(bad((e) => ((kick(e) as unknown as Record<string, unknown>).bucket = 'percussion'))).toBe(true);
    expect(bad((e) => (e.score!.bars[0].index = 0))).toBe(true);
    expect(bad((e) => (e.scoreHash = 'x'))).toBe(true);
    expect(bad((e) => (e.score!.tempoMap = []))).toBe(true);
  });

  it('every semantic fixture names a section of SPEC.md that exists', () => {
    const spec = readFileSync(resolve(EXPORT_DIR, 'SPEC.md'), 'utf8');
    const anchors = new Set([...spec.matchAll(/^#{2,3} (.+)$/gm)].map((m) => m[1].toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/ /g, '-')));
    const cases = [
      'guest-entry-without-play',
      'guest-layers-play-only-through-an-entry',
      'untouched-home-layers-follow-newlayers',
      'mask-one-char-per-bar',
      'phase-segment-replaces-anchor',
      'splits-have-no-audio-effect',
      'fades-follow-runs-across-sections',
      'gain-envelope-is-applied',
      'instance-order',
      'mute-solo-silences',
      'timing-frames',
      'alternatives-play-one-take-per-section',
    ];
    for (const name of cases) {
      const fixture = JSON.parse(readFileSync(resolve(EXPORT_DIR, `fixtures/semantics/${name}.json`), 'utf8')) as { spec: string };
      const anchor = fixture.spec.split('#')[1];
      expect([name, anchors.has(anchor)]).toEqual([name, true]);
      expect(spec.includes(`fixtures/semantics/${name}.json`), `${name} is cited in SPEC.md`).toBe(true);
    }
  });
});
