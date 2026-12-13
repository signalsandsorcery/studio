/**
 * The export's resolved score (S-311, phase C, D-130 / D-131): timing maps,
 * the bar grid, sections, and per layer its spans (the lowering's lanes on
 * the song grid), effects and — when asked for — its notes in arrangement
 * frames, read through the geometry's runs exactly as the audio plays them.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { exportArrangementPayload, exportTimingPayload } from '../../export';
import {
  exportHarmonyPayload,
  exportLyricsPayload,
  exportScore,
  exportScorePayload,
  gmDrumClass,
  scoreBucket,
  scoreDrumClass,
  SCORE_NOTE_FIELDS,
  type ExportScoreV1,
  type LoopNote,
  type ScoreSceneHarmonyInput,
  type ScoreSectionInput,
  type ScoreTrackInput,
} from '../../exportScore';
import { jsRound } from '../../time';
import { canonicalJson } from '../canonical';
import { planGeometry } from '../geometry';
import { lowerLiteral } from '../lower';
import { seedDoc } from '../seed';
import { asArrangementId, type SceneCatalog, type SceneId, type TrackId } from '../types';
import { applyOps } from '../apply';
import { seedOps } from '../seed';
import { asSceneId, asVariantId } from '../types';
import { applyOk, sha256 } from './helpers';
import { CATALOG, guestRun, paint, SCENARIOS, treatments, type Scenario } from './scenarios';

const EXPORT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../export');
const T = (s: string) => s as TrackId;

const quarters = (beats: number, extra: Partial<LoopNote> = {}): LoopNote[] =>
  Array.from({ length: beats }, (_, k) => ({
    startTime: k,
    duration: 0.25,
    pitch: 36,
    velocity: 100,
    ...extra,
  }));
const loopBeatsOf = (catalog: SceneCatalog, trackId: string): number => {
  const scene = catalog.scenes.find((s) => s.id === catalog.tracks.find((t) => t.id === trackId)!.homeSceneId)!;
  const [n, d] = scene.meter.split('/').map(Number);
  return scene.loopBars * ((n * 4) / d);
};
function scoreOf(sc: Scenario, tracks: Record<string, ScoreTrackInput> = {}, notes = true): ExportScoreV1 {
  return exportScore({
    lowered: lowerLiteral(sc.doc, sc.lowerCatalog),
    catalog: sc.lowerCatalog,
    bpm: sc.bpm,
    sampleRate: sc.sampleRate,
    tracks,
    notes,
  });
}

describe('timing: tempo, meters, bars, sections', () => {
  it('one tempo; a meter entry where the meter changes (4/4 → 3/4); a contiguous bar grid; sections with their scenes', () => {
    const sc = guestRun();
    const s = scoreOf(sc);
    const fpq = (sc.sampleRate * 60) / sc.bpm;
    expect(s.tempoMap).toEqual([{ bar: 1, beat: 0, frame: 0, bpm: sc.bpm }]);
    expect(s.meterMap.map((m) => [m.bar, `${m.numerator}/${m.denominator}`])).toEqual([
      [1, '4/4'],
      [20, '3/4'],
    ]);
    expect(s.meterMap[1].frame).toBe(jsRound(s.meterMap[1].beat * fpq));
    expect(s.sections.map((x) => [x.sourceSceneId, x.firstBar, x.lengthBars])).toEqual([
      ['sc_a', 1, 6],
      ['sc_b', 7, 6],
      ['sc_b', 13, 7],
      ['sc_c', 20, 4],
    ]);
    expect(s.bars.map((b) => b.index)).toEqual(Array.from({ length: 23 }, (_, k) => k + 1));
    s.bars.forEach((b, k) => k > 0 && expect(b.startFrame).toBe(s.bars[k - 1].startFrame + s.bars[k - 1].lengthFrames));
    const timing = exportTimingPayload({
      lowered: lowerLiteral(sc.doc, sc.lowerCatalog),
      bpm: sc.bpm,
      sampleRate: sc.sampleRate,
    });
    const last = s.bars[s.bars.length - 1];
    expect(last.startFrame + last.lengthFrames).toBe(timing.endFrame);
  });
});

describe('notes in arrangement frames', () => {
  it("a note on every quarter of a's kick loop lands on every beat of every span it plays — carried as a guest across b, b′ and the 3/4 c", () => {
    const sc = guestRun();
    const s = scoreOf(sc, {
      t_a_kick: {
        role: 'kicks',
        notes: quarters(loopBeatsOf(sc.lowerCatalog, 't_a_kick')),
      },
    });
    const kick = s.layers.find((l) => l.layerId === 't_a_kick')!;
    const fpq = (sc.sampleRate * 60) / sc.bpm;
    const expected: number[] = [];
    for (const span of kick.spans) {
      for (let beat = Math.round(span.startFrame / fpq); jsRound(beat * fpq) < span.endFrame; beat++) expected.push(jsRound(beat * fpq));
    }
    expect(kick.notes!.map((n) => n[0])).toEqual(expected);
    expect(kick.spans.map((x) => x.section)).toEqual(['arr-guest-run:i1', 'arr-guest-run:i2', 'arr-guest-run:i3', 'arr-guest-run:i4']);
    expect(kick.spans.slice(1).map((x) => x.continues)).toEqual([true, true, true]);
    expect([kick.drumClass, kick.bucket, s.noteFields]).toEqual(['kick', 'drums', SCORE_NOTE_FIELDS]);
  });
});

describe("spans are the lowering's lanes on the song grid", () => {
  it('one span per payload run, same section, bars and level', () => {
    for (const sc of [paint(), guestRun()]) {
      const lowered = lowerLiteral(sc.doc, sc.lowerCatalog);
      const payload = exportArrangementPayload(lowered, 'h');
      const s = scoreOf(sc);
      const firstBar = new Map(s.sections.map((x) => [x.instanceId, x.firstBar]));
      for (const layer of payload.layers) {
        const spans = s.layers.find((l) => l.layerId === layer.layerId)!.spans;
        expect(spans.map((x) => [x.section, x.startBar - firstBar.get(x.section)! + 1, x.gainDb])).toEqual(
          layer.runs.map((r) => [r.section, r.enterBar, r.gainDb]),
        );
      }
    }
  });
});

describe('roles', () => {
  it('buckets and drum classes from the role; 808s are bass; GM pieces', () => {
    expect(['kicks', '808s', 'pads', 'lead', 'unclassified', null].map(scoreBucket)).toEqual(['drums', 'bass', 'harmony', 'top', null, null]);
    expect(['kicks', 'hats', 'drums', '808s', 'bass'].map(scoreDrumClass)).toEqual(['kick', 'hat', 'kit', null, null]);
    expect([36, 38, 42, 49, 45, 20].map(gmDrumClass)).toEqual(['kick', 'snare', 'hat', 'cymbal', 'perc', 'unknown']);
  });

  it('the hash payload: notes null when left out', () => {
    const s = scoreOf(paint(), { t_a_kick: { role: 'kicks', notes: quarters(16) } }, false);
    expect(s.noteFields).toBeUndefined();
    expect(exportScorePayload(s, 'h').layers.every((l) => l.notes === null)).toBe(true);
  });
});

/** Every track: a note on each quarter plus an off-beat one, so phase and wraps show. */
function allNotes(catalog: SceneCatalog): Record<string, ScoreTrackInput> {
  return Object.fromEntries(
    catalog.tracks.map((t) => {
      const beats = loopBeatsOf(catalog, t.id);
      return [
        t.id,
        {
          role: t.role ?? null,
          notes: [...quarters(beats), { startTime: 1.5, duration: 0.5, pitch: 64, velocity: 80 }],
        },
      ];
    }),
  );
}

/** Every track: a note on every eighth, so a note sits on every run's first downbeat and every seam. */
function eighths(catalog: SceneCatalog): Record<string, ScoreTrackInput> {
  return Object.fromEntries(
    catalog.tracks.map((t) => [
      t.id,
      {
        role: t.role ?? null,
        notes: Array.from({ length: loopBeatsOf(catalog, t.id) * 2 }, (_, k) => ({
          startTime: k / 2,
          duration: 0.5,
          pitch: 60,
          velocity: 100,
        })),
      },
    ]),
  );
}
/** The literal scenarios at their own tempo, and again at awkward tempos and rates (frames that never divide evenly). */
const AWKWARD: Array<[number, number]> = [
  [89, 44100],
  [113, 44100],
  [127, 48000],
  [97, 96000],
  [141, 44100],
];
const tempoCases = (): Scenario[] => SCENARIOS.flatMap((make) => [make(), ...AWKWARD.map(([bpm, sampleRate]) => ({ ...make(), bpm, sampleRate }))]);

describe("notes: where the geometry's passes put them, on every literal scenario", () => {
  it("every note sits where its pass's beat position says (within a frame, plus the stem's whole-frame drift per loop pass), none missing or extra", () => {
    for (const sc of tempoCases()) {
      const lowered = lowerLiteral(sc.doc, sc.lowerCatalog);
      for (const tracks of [allNotes(sc.lowerCatalog), eighths(sc.lowerCatalog)]) {
        const s = exportScore({
          lowered,
          catalog: sc.lowerCatalog,
          bpm: sc.bpm,
          sampleRate: sc.sampleRate,
          tracks,
          notes: true,
        });
        const fpq = (sc.sampleRate * 60) / sc.bpm;
        const geometry = planGeometry(lowered, sc.lowerCatalog, { bpm: sc.bpm }, { carve: 'all' });
        const silent = new Set(lowered.silentStems ?? []);
        for (const layer of geometry.layers) {
          const id = layer.trackId as string;
          if (silent.has(layer.stemRef)) continue;
          // A stem is N = jsRound(loopBeats × fpq) whole frames, so its k-th pass seam since the run's chain began (a carried-on run
          // continues the same looped source) sits up to k·|N − exact| off the beat grid (SPEC "Score"). Within a pass a note sounds
          // where the audio does (SPEC "Notes"): the run's start frame, its source offset frame and the note's own frame are each
          // rounded, so up to 1.5 frames off the ideal grid (S-373: hit by a run entering on a beat at 113 bpm / 44.1 kHz; bar-aligned
          // runs reach 1.24 at 89 bpm / 48 kHz too — the old 1-frame bound held at this suite's tempos by luck).
          const want: Array<[number, number]> = [];
          let chained = 0;
          for (const run of layer.runs.filter((r) => r.kind === 'lane' || r.kind === 'loop')) {
            const drift = Math.abs(jsRound(run.loopBeats * fpq) - run.loopBeats * fpq);
            const base = run.continues ? chained : 0;
            chained = base + run.passes.length;
            run.passes.forEach((pass, j) => {
              const k = base + j;
              for (const n of tracks[id].notes!) {
                if (n.startTime >= pass.sourceOffsetBeats && n.startTime < pass.sourceOffsetBeats + pass.lengthBeats)
                  want.push([(pass.startBeat + n.startTime - pass.sourceOffsetBeats) * fpq, 1.5 + (k + 1) * drift]);
              }
            });
          }
          const got = (s.layers.find((l) => l.layerId === id)?.notes ?? []).map((n) => n[0]);
          want.sort((a, b) => a[0] - b[0]);
          expect([sc.name, sc.bpm, sc.sampleRate, id, got.length]).toEqual([sc.name, sc.bpm, sc.sampleRate, id, want.length]);
          got.forEach((f, k) => expect(Math.abs(f - want[k][0]), `${sc.name} @${sc.bpm}/${sc.sampleRate} ${id} note ${k}`).toBeLessThanOrEqual(want[k][1]));
        }
      }
    }
  });

  it('a mid-loop home entry reads its anchored loop position: the bass entering at verse bar 3 plays loop bar 3 there, its bar 1 first at bar 5', () => {
    const sc = paint(); // verse: 8 bars of a 4-bar loop, bass mask 00111111
    const s = scoreOf(sc, {
      t_a_bass: {
        role: 'bass',
        notes: [
          { startTime: 0, duration: 1, pitch: 40, velocity: 90 },
          { startTime: 8, duration: 1, pitch: 43, velocity: 90 },
        ],
      },
    });
    const bass = s.layers.find((l) => l.layerId === 't_a_bass')!;
    const barOf = (f: number) => s.bars.findIndex((b) => b.startFrame <= f && f < b.startFrame + b.lengthFrames) + 1;
    expect(bass.notes!.map((n) => [barOf(n[0]), n[1]])).toEqual([
      [3, 43],
      [5, 40],
      [7, 43],
    ]);
  });

  it('a guest entering mid-section reads its loop from 0 there; its first note is struck at the entry', () => {
    const sc = guestRun(); // a's pad enters the chorus (mask 000111) as a guest
    const s = scoreOf(sc, {
      t_a_pad: {
        role: 'pads',
        notes: [{ startTime: 0, duration: 4, pitch: 60, velocity: 70 }],
      },
    });
    const pad = s.layers.find((l) => l.layerId === 't_a_pad')!;
    const guest = pad.spans.find((x) => x.section === 'arr-guest-run:i2')!;
    expect(pad.notes!.filter((n) => n[0] >= guest.startFrame && n[0] < guest.endFrame).map((n) => n[0])).toEqual([guest.startFrame]);
  });

  it("a note's length runs on across a carried-on section boundary and stops where its run ends", () => {
    const sc = guestRun();
    const loop = loopBeatsOf(sc.lowerCatalog, 't_a_kick');
    const s = scoreOf(sc, {
      t_a_kick: {
        role: 'kicks',
        notes: [{ startTime: loop - 1, duration: 8, pitch: 36, velocity: 100 }],
      },
    });
    const kick = s.layers.find((l) => l.layerId === 't_a_kick')!;
    const fpq = (sc.sampleRate * 60) / sc.bpm;
    const chainEnd = kick.spans[kick.spans.length - 1].endFrame;
    for (const [frame, , , dur] of kick.notes!) expect(dur).toBe(Math.min(jsRound(8 * fpq), chainEnd - frame));
    expect(kick.notes!.some(([frame, , , dur]) => kick.spans.some((x) => x.continues && frame < x.startFrame && frame + dur > x.startFrame))).toBe(true);
  });

  it('notes outside the loop or out of MIDI range are dropped', () => {
    const s = scoreOf(paint(), {
      t_a_kick: {
        role: 'kicks',
        notes: [
          { startTime: 16, duration: 1, pitch: 36, velocity: 100 },
          { startTime: -1, duration: 1, pitch: 36, velocity: 100 },
          { startTime: 1, duration: 1, pitch: 128, velocity: 100 },
          { startTime: 1, duration: 1, pitch: 36, velocity: 0 },
          { startTime: Number.NaN, duration: 1, pitch: 36, velocity: 100 },
        ],
      },
    });
    expect(s.layers.find((l) => l.layerId === 't_a_kick')!.notes).toEqual([]);
  });
});

describe('effects', () => {
  const NOTES: Record<string, ScoreTrackInput> = {
    t_b_chords: { role: 'chords', notes: quarters(32, { pitch: 60 }) },
    t_c_bell: { role: 'keys', notes: quarters(12, { pitch: 72 }) },
    t_b_riser: { role: null },
  };

  it('each placed effect that sounds is listed with its window; a riser starts before its bar', () => {
    const sc = treatments();
    const s = scoreOf(sc, NOTES);
    const lowered = lowerLiteral(sc.doc, sc.lowerCatalog);
    const placed = lowered.blocks.flatMap((b) => (b.treatments ?? []).map((t) => [b.block_id, lowered.stems[t.stem_ref].trackId, t.type, Math.trunc(t.bar)]));
    const listed = s.layers.flatMap((l) => l.treatments.map((t) => [t.section, l.layerId, t.type, t.type === 'loop' ? t.bar : t.bar]));
    expect(listed.length).toBe(placed.length);
    const mode = Object.fromEntries(s.layers.flatMap((l) => l.treatments.map((t) => [t.type, t.mode])));
    // The geometry's own modes agree with the score's list of replacing effects.
    for (const l of s.layers) for (const t of l.treatments) expect([t.type, t.mode]).toEqual([t.type, ['fill_roll8', 'fill_roll16', 'fill_accel', 'stutter', 'reverse_bar', 'gap', 'hp_sweep', 'lp_sweep', 'tape_stop', 'loop'].includes(t.type) ? 'replace' : 'add']);
    expect(mode).toMatchObject({
      reverse_bar: 'replace',
      gap: 'replace',
      hp_sweep: 'replace',
      loop: 'replace',
      crash_wash: 'add',
      asset_riser: 'add',
      asset_hit: 'add',
    });
    const riser = s.layers.find((l) => l.layerId === 't_b_riser')!.treatments[0];
    const barStart = s.bars.find((b) => b.index === s.sections[0].firstBar + riser.bar - 1)!.startFrame;
    expect(riser.startFrame).toBeLessThan(barStart);
    // Every window covers at least its own bars (a whole-bar gap renders nothing, but silences its bar).
    const firstBar = new Map(s.sections.map((x) => [x.instanceId, x.firstBar]));
    for (const l of s.layers) {
      for (const t of l.treatments) {
        const from = s.bars[firstBar.get(t.section)! + t.bar - 2];
        const to = s.bars[firstBar.get(t.section)! + t.bar + t.bars - 3];
        expect([l.layerId, t.type, t.startFrame <= from.startFrame, t.endFrame >= to.startFrame + to.lengthFrames]).toEqual([l.layerId, t.type, true, true]);
      }
    }
  });

  it("bars an effect replaces carry no notes; a bar loop replays its window's notes", () => {
    const sc = treatments();
    const s = scoreOf(sc, NOTES);
    for (const layer of s.layers.filter((l) => l.notes)) {
      for (const t of layer.treatments.filter((x) => x.mode === 'replace')) {
        const inside = layer.notes!.filter((n) => n[0] >= t.startFrame && n[0] < t.endFrame);
        if (t.type === 'loop') expect(inside.length, `${layer.layerId} ${t.type}`).toBeGreaterThan(0);
        else expect(inside, `${layer.layerId} ${t.type} bar ${t.bar}`).toEqual([]);
      }
    }
  });
});

describe('what sounds', () => {
  it('a muted layer is silent: no spans, effects or notes; the rest unchanged', () => {
    const doc = applyOk(
      seedDoc(CATALOG, ['sc_a'] as SceneId[], {
        arrangementId: asArrangementId('arr'),
        projectId: 'p',
      }),
      [{ op: 'set_track_mute', trackId: T('t_a_bass'), muted: true }],
      { catalog: CATALOG },
    ).doc!;
    const s = exportScore({
      lowered: lowerLiteral(doc, CATALOG),
      catalog: CATALOG,
      bpm: 120,
      sampleRate: 48000,
      tracks: allNotes(CATALOG),
      notes: true,
    });
    const bass = s.layers.find((l) => l.layerId === 't_a_bass')!;
    expect([bass.silent, bass.spans, bass.treatments, bass.notes]).toEqual([true, [], [], undefined]);
    expect(s.layers.find((l) => l.layerId === 't_a_kick')!.notes!.length).toBeGreaterThan(0);
  });

  it('takes: a resting unit has no spans or notes in that section', () => {
    const takes: SceneCatalog = {
      ...CATALOG,
      tracks: [
        ...CATALOG.tracks,
        {
          id: T('t_a_take1'),
          homeSceneId: 'sc_a' as SceneId,
          name: 'take1',
          role: 'vocals',
          altGroupId: 'g',
          altOrder: 0,
        },
        {
          id: T('t_a_take2'),
          homeSceneId: 'sc_a' as SceneId,
          name: 'take2',
          role: 'vocals',
          altGroupId: 'g',
          altOrder: 1,
        },
      ],
    };
    const doc = seedDoc(takes, ['sc_a', 'sc_a'] as SceneId[], {
      arrangementId: asArrangementId('arr'),
      projectId: 'p',
    });
    const s = exportScore({
      lowered: lowerLiteral(doc, takes),
      catalog: takes,
      bpm: 120,
      sampleRate: 48000,
      tracks: allNotes(takes),
      notes: true,
    });
    const of = (id: string) => s.layers.find((l) => l.layerId === id)!;
    expect([of('t_a_take1').spans.map((x) => x.section), of('t_a_take2').spans.map((x) => x.section)]).toEqual([['arr:i1'], ['arr:i2']]);
    const i2 = s.sections[1];
    const i2Start = s.bars[i2.firstBar - 1].startFrame;
    expect(of('t_a_take1').notes!.every((n) => n[0] < i2Start)).toBe(true);
    expect(of('t_a_take2').notes!.every((n) => n[0] >= i2Start)).toBe(true);
  });

  it('spans carry the level, the gain envelope and the fades in frames', () => {
    const sc = paint();
    const s = scoreOf(sc);
    const fpq = (sc.sampleRate * 60) / sc.bpm;
    const bass = s.layers.find((l) => l.layerId === 't_a_bass')!.spans[0];
    expect(bass.fadeIn).toEqual({
      frames: jsRound(12 * fpq),
      curve: 'equalPower',
    });
    const chords = s.layers.find((l) => l.layerId === 't_b_chords')!.spans[0];
    expect([chords.gainDb, chords.fadeOut]).toEqual([-3, { frames: jsRound(4 * fpq), curve: 'equalPower' }]);
  });
});

describe('the kit and the hash', () => {
  it("a whole kit ('drums') maps each played pitch to its piece", () => {
    const s = scoreOf(paint(), {
      t_b_kick: {
        role: 'drums',
        notes: [36, 38, 42, 42, 49].map((pitch, k) => ({
          startTime: k,
          duration: 0.25,
          pitch,
          velocity: 100,
        })),
      },
    });
    const kit = s.layers.find((l) => l.layerId === 't_b_kick')!;
    expect([kit.drumClass, kit.drumMap, kit.bucket]).toEqual(['kit', { '36': 'kick', '38': 'snare', '42': 'hat', '49': 'cymbal' }, 'drums']);
  });

  it('scoreHash moves with the notes and the activity, not with a track name; the same input gives the same score', () => {
    const sc = paint();
    const hash = (s: ExportScoreV1) => sha256(canonicalJson(exportScorePayload(s, 'timing')));
    const tracks = allNotes(sc.lowerCatalog);
    const base = scoreOf(sc, tracks);
    expect(hash(scoreOf(sc, tracks))).toBe(hash(base));
    const renamed: Scenario = {
      ...sc,
      lowerCatalog: {
        ...sc.lowerCatalog,
        tracks: sc.lowerCatalog.tracks.map((t) => ({
          ...t,
          name: `${t.name} (renamed)`,
        })),
      },
    };
    expect(hash(scoreOf(renamed, tracks))).toBe(hash(base));
    const moved = {
      ...tracks,
      t_a_kick: { ...tracks.t_a_kick, notes: quarters(16, { velocity: 90 }) },
    };
    expect(hash(scoreOf(sc, moved))).not.toBe(hash(base));
    expect(hash(scoreOf(sc, tracks, false))).not.toBe(hash(base));
  });
});

// ---------------------------------------------------------------------------
// The song's words (S-409, exportVersion 1.4.0)
// ---------------------------------------------------------------------------

/** Verse, chorus, verse, chorus, bridge: the verse and chorus scenes each play twice. */
const songWithWords = (): Scenario => ({
  name: 'song-with-words',
  about: 'verse / chorus / verse / chorus / bridge',
  catalog: CATALOG,
  lowerCatalog: CATALOG,
  ops: [],
  doc: seedDoc(CATALOG, ['sc_a', 'sc_b', 'sc_a', 'sc_b', 'sc_c'] as SceneId[], { arrangementId: asArrangementId('arr-words'), projectId: 'proj-literal' }),
  bpm: 120,
  sampleRate: 48000,
});
const CHORUS = ['So let it rise, let it rise', 'Over the roofs and the wires', 'Let it rise'];
/** As the host passes them from its song lyric document: a chorus that repeats carries its words in full; the bridge is instrumental. */
const SONG_WORDS: Record<string, ScoreSectionInput> = {
  'arr-words:i1': { role: 'verse', lyrics: ['Lights come on along the river', 'Every window holds a name'] },
  'arr-words:i2': { role: 'chorus', lyrics: CHORUS },
  'arr-words:i3': { role: 'verse', lyrics: ['Morning finds me at the corner', 'Counting what the night forgot'] },
  'arr-words:i4': { role: 'chorus', lyrics: CHORUS },
  'arr-words:i5': { role: 'bridge', lyrics: [] },
};

describe("the song's words on the sections (1.4.0)", () => {
  const sc = songWithWords();
  const lowered = lowerLiteral(sc.doc, sc.lowerCatalog);
  const scoreWith = (sections?: Record<string, ScoreSectionInput>) => exportScore({ lowered, catalog: sc.lowerCatalog, bpm: 120, sampleRate: 48000, sections });
  const hash = (s: ExportScoreV1) => sha256(canonicalJson(exportScorePayload(s, 'timing')));

  it('every section carries its words when the song has any: a repeat in full, an instrumental section []; its role beside them', () => {
    const score = scoreWith(SONG_WORDS);
    expect(score.sections.map((s) => [s.instanceId, s.sourceSceneId, s.role, s.lyrics?.lines])).toEqual([
      ['arr-words:i1', 'sc_a', 'verse', SONG_WORDS['arr-words:i1'].lyrics],
      ['arr-words:i2', 'sc_b', 'chorus', CHORUS],
      ['arr-words:i3', 'sc_a', 'verse', SONG_WORDS['arr-words:i3'].lyrics],
      ['arr-words:i4', 'sc_b', 'chorus', CHORUS],
      ['arr-words:i5', 'sc_c', 'bridge', []],
    ]);
    // Sections the host says nothing about still carry lyrics (no lines), so a reader can tell "no words here" from "no words at all".
    const one = scoreWith({ 'arr-words:i2': { lyrics: CHORUS } });
    expect(one.sections.map((s) => s.lyrics?.lines.length)).toEqual([0, 3, 0, 0, 0]);
    expect(one.sections.some((s) => s.role !== undefined)).toBe(false);
  });

  it('no words: no lyrics on any section and no lyrics payload; roles alone still fill the reserved role', () => {
    const none = scoreWith();
    expect(none.sections.some((s) => 'lyrics' in s || 'role' in s)).toBe(false);
    expect(exportLyricsPayload(none)).toBeNull();
    const empty = scoreWith({ 'arr-words:i1': { role: 'Verse', lyrics: [] }, 'arr-words:i2': { role: '  ', lyrics: null } });
    expect(empty.sections.some((s) => 'lyrics' in s)).toBe(false);
    expect(exportLyricsPayload(empty)).toBeNull();
    // Trimmed and lower-cased; blank = none.
    expect(empty.sections.map((s) => s.role)).toEqual(['verse', undefined, undefined, undefined, undefined]);
  });

  it('ids the arrangement does not place (a removed section, a spare verse, inherited keys) are ignored; the input is copied', () => {
    const words = { ...SONG_WORDS, 'arr-words:i9': { role: 'verse', lyrics: ['a spare verse'] } };
    const proto = Object.create({ 'arr-words:i5': { lyrics: ['inherited'] } }) as Record<string, ScoreSectionInput>;
    expect(scoreWith(proto).sections.some((s) => s.lyrics)).toBe(false);
    const lines = ['one', 'two'];
    const score = scoreWith({ ...words, 'arr-words:i1': { lyrics: lines } });
    lines.push('three');
    expect(score.sections[0].lyrics!.lines).toEqual(['one', 'two']);
    expect(score.sections.map((s) => s.instanceId)).toEqual(['arr-words:i1', 'arr-words:i2', 'arr-words:i3', 'arr-words:i4', 'arr-words:i5']);
  });

  it('scoreHash covers the roles, not the words; lyricsHash the words, not the roles; no words = the score and scoreHash of before', () => {
    const before = scoreWith();
    const sung = scoreWith(SONG_WORDS);
    const wordsOnly = scoreWith(Object.fromEntries(Object.entries(SONG_WORDS).map(([id, w]) => [id, { lyrics: w.lyrics }])));
    expect(hash(wordsOnly)).toBe(hash(before));
    expect(hash(sung)).not.toBe(hash(before));
    const lyricsHash = (s: ExportScoreV1) => sha256(canonicalJson(exportLyricsPayload(s)));
    expect(lyricsHash(wordsOnly)).toBe(lyricsHash(sung));
    const edited = scoreWith({ ...SONG_WORDS, 'arr-words:i3': { role: 'verse', lyrics: ['Morning finds me at the corner', 'Counting what the night forgets'] } });
    expect(lyricsHash(edited)).not.toBe(lyricsHash(sung));
    expect(hash(edited)).toBe(hash(sung));
    expect(exportLyricsPayload(sung)!.sections[4]).toEqual({ id: 'arr-words:i5', lines: [] });
    // A score with no input is the 1.3 score exactly.
    expect(scoreWith({})).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// The scenes' harmony (exportVersion 1.5.0): the fixture's scenario
// ---------------------------------------------------------------------------

/** Two pickup bars, a verse stretched to 6 bars (its 4-bar plan repeats), a chorus with a gap in its plan, a bridge with no plan. */
const songWithHarmony = (): Scenario => {
  const seeded = applyOps(null, seedOps(CATALOG, ['sc_a', 'sc_b', 'sc_c'].map(asSceneId), { arrangementId: asArrangementId('arr-harmony'), projectId: 'proj-literal', name: 'harmony' }), { catalog: CATALOG });
  const doc = applyOk(seeded.doc, [
    { op: 'set_pickup_bars', pickupBars: 2 },
    { op: 'set_variant_length', variantId: asVariantId('arr-harmony:v1'), lengthBars: 6 },
  ]).doc!;
  return { name: 'song-with-harmony', about: 'pickup / verse ×1.5 / chorus / bridge', catalog: CATALOG, lowerCatalog: CATALOG, ops: [], doc, bpm: 120, sampleRate: 48000 };
};
const SCENE_HARMONY: Record<string, ScoreSceneHarmonyInput> = {
  sc_a: {
    key: { tonic: 'C', mode: 'major' },
    chords: [
      { startQn: 0, endQn: 8, root: 'C', quality: 'maj', symbol: 'C', pitchClasses: [0, 4, 7] },
      { startQn: 8, endQn: 16, root: 'A', quality: 'min', symbol: 'Am', pitchClasses: [9, 0, 4] },
    ],
  },
  sc_b: {
    key: { tonic: 'C', mode: 'major' },
    chords: [
      { startQn: 0, endQn: 16, root: 'F', quality: 'maj', symbol: 'F', pitchClasses: [5, 9, 0] },
      { startQn: 16, endQn: 24, root: 'G', quality: '7', symbol: 'G7', pitchClasses: [7, 11, 2, 5] },
    ],
  },
};

// ---------------------------------------------------------------------------
// Fixtures (export/fixtures/semantics/score-*.json; UPDATE_GOLDEN=1 rewrites)
// ---------------------------------------------------------------------------

function golden(rel: string, value: unknown): void {
  const file = resolve(EXPORT_DIR, rel);
  const json = `${JSON.stringify(value, null, 2)}\n`;
  if (process.env.UPDATE_GOLDEN === '1') {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, json);
  }
  expect(json, rel).toBe(readFileSync(file, 'utf8'));
}

describe('the score fixtures', () => {
  const CASES: Array<{
    name: string;
    rule: string;
    spec?: string;
    make: () => Scenario;
    tracks: (c: SceneCatalog) => Record<string, ScoreTrackInput>;
    sections?: Record<string, ScoreSectionInput>;
    scenes?: Record<string, ScoreSceneHarmonyInput>;
  }> = [
    {
      name: 'score-notes-follow-the-loop',
      rule: "A layer's notes are its loop's MIDI read where it plays: a guest carried across sections (and a 3/4 one) keeps its loop position, a home layer re-anchors at each section, a phase override and a mid-section guest entry read from where the arrangement says.",
      make: guestRun,
      tracks: (c) => ({
        t_a_kick: {
          role: 'kicks',
          notes: quarters(loopBeatsOf(c, 't_a_kick')),
        },
        t_a_pad: {
          role: 'pads',
          notes: [{ startTime: 0, duration: 4, pitch: 60, velocity: 70 }],
        },
        t_b_chords: {
          role: 'chords',
          notes: [
            { startTime: 0, duration: 2, pitch: 64, velocity: 80 },
            { startTime: 16, duration: 2, pitch: 67, velocity: 80 },
          ],
        },
        t_b_lead: {
          role: 'lead',
          notes: [{ startTime: 2.5, duration: 0.5, pitch: 76, velocity: 96 }],
        },
      }),
    },
    {
      name: 'score-effects-and-notes',
      rule: "Placed effects are listed with their windows. Bars an effect replaces carry no notes; a bar loop replays its window's notes; hits and risers play on top (a riser starts before its bar).",
      make: treatments,
      tracks: () => ({
        t_b_chords: { role: 'chords', notes: quarters(32, { pitch: 60 }) },
        t_c_bell: {
          role: 'keys',
          notes: [
            { startTime: 0, duration: 1, pitch: 72, velocity: 90 },
            { startTime: 3, duration: 1, pitch: 74, velocity: 90 },
          ],
        },
        t_a_crash: { role: 'cymbals' },
        t_b_riser: { role: null },
        t_b_impact: { role: null },
      }),
    },
    {
      name: 'score-lyrics-per-section',
      rule: "When the song has words, every section of the score carries the words sung there (lyrics.lines, one line per phrase), and a section the song repeats (a chorus) carries them in full; a section with no words has none ([]). role is the section's part in the song form. The words are not timing and not what plays: timingHash, arrangementHash and scoreHash ignore them; lyricsHash covers them.",
      spec: 'SPEC.md#lyrics',
      make: songWithWords,
      tracks: () => ({ t_a_kick: { role: 'kicks' }, t_b_lead: { role: 'vocals' } }),
      sections: SONG_WORDS,
    },
    {
      name: 'score-harmony-follows-the-loop',
      rule: "The score's harmony reads each section's scene chord plan as its home layers read the loop: from the section's downbeat, wrapping every loop, so a plan repeats through a longer section and the pickup bars play the plan's last bars. Beats the plan doesn't cover, and sections whose scene has no plan, are explicit unknown events (symbol null), and so is a section without a key in the key map. The harmony is not timing and not what plays: timingHash, arrangementHash and scoreHash ignore it; harmonyHash covers it.",
      spec: 'SPEC.md#harmony',
      make: songWithHarmony,
      tracks: () => ({ t_a_pad: { role: 'pads' }, t_b_chords: { role: 'chords' } }),
      scenes: SCENE_HARMONY,
    },
  ];

  for (const c of CASES) {
    it(`${c.name}: the score a reader should arrive at`, () => {
      const sc = c.make();
      const tracks = c.tracks(sc.lowerCatalog);
      const lowered = lowerLiteral(sc.doc, sc.lowerCatalog);
      const timing = exportTimingPayload({
        lowered,
        bpm: sc.bpm,
        sampleRate: sc.sampleRate,
      });
      const timingHash = sha256(canonicalJson(timing));
      const score = exportScore({
        lowered,
        catalog: sc.lowerCatalog,
        bpm: sc.bpm,
        sampleRate: sc.sampleRate,
        tracks,
        notes: true,
        sections: c.sections,
        scenes: c.scenes,
      });
      const lyrics = exportLyricsPayload(score);
      const harmony = exportHarmonyPayload(score);
      golden(`fixtures/semantics/${c.name}.json`, {
        rule: c.rule,
        spec: c.spec ?? 'SPEC.md#score',
        bpm: sc.bpm,
        sampleRate: sc.sampleRate,
        catalog: sc.lowerCatalog,
        doc: sc.doc,
        tracks,
        ...(c.sections ? { sections: c.sections } : {}),
        ...(c.scenes ? { scenes: c.scenes } : {}),
        expected: {
          timingHash,
          score,
          scoreHash: sha256(canonicalJson(exportScorePayload(score, timingHash))),
          ...(lyrics ? { lyricsHash: sha256(canonicalJson(lyrics)) } : {}),
          ...(harmony ? { harmonyHash: sha256(canonicalJson(harmony)) } : {}),
        },
      });
      const spec = readFileSync(resolve(EXPORT_DIR, 'SPEC.md'), 'utf8');
      expect(spec).toMatch(/^## Score$/m);
      expect(spec.includes(`fixtures/semantics/${c.name}.json`), `${c.name} is cited in SPEC.md`).toBe(true);
    });
  }
});
