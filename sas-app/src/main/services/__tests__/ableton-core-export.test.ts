/**
 * @jest-environment node
 *
 * A scene or a project for Ableton Live from a made-up document. Every bundle is read by the extension's own planner
 * (sas-ableton-extension/src/plan.ts), so what counts is what Live would make of it.
 */
import { describe, it, expect, afterEach } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { abletonLayerOf, uniqueTrackNames, writeAbletonBundle, type AbletonCoreSource } from '../ableton-core-export';
import type { CoreDocument, CoreScene, CoreTrack } from '../core-document';
import { WavReader } from '../arranger/wav-stream';
import type { AbletonExportManifest } from '../../../shared/types/ableton-export.types';
import { planMaterialization } from '../../../../../sas-ableton-extension/src/plan';

const SYNTH = '@signalsandsorcery/synth-generator';
const LOOPS = '@signalsandsorcery/loops';

const tmps: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ableton-core-export-'));
  tmps.push(d);
  return d;
};
afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function track(id: string, name: string, owner: string | null, extra: Partial<CoreTrack> = {}): CoreTrack {
  return {
    id, name, role: owner === SYNTH ? 'leads' : null, busId: null, levelDb: -6, pan: 0.3, muted: false, soloed: false,
    clipId: `clip-${id}`, chain: owner ? [{ type: 'builtin', id: 's', enabled: true, fields: {} }] : [], audioClips: [],
    meta: owner ? { 'app.owner': owner } : {}, data: {}, ...extra,
  };
}

function scene(id: string, name: string, bars: number, meter: { num: number; den: number }, tracks: CoreTrack[], extra: Partial<CoreScene> = {}): CoreScene {
  return {
    id, name, lengthBars: bars, meter, levelDb: 0, muted: false, buses: [], tracks, meta: {}, chords: [] as never,
    key: { tonic: 'A', mode: 'minor' }, kind: { type: 'scene' }, data: {}, ...extra,
  };
}

function doc(scenes: CoreScene[], seq = 7): CoreDocument {
  return {
    seq, committed: { generation: 1, lastSeq: seq }, mode: 'readWrite' as never, readOnly: null, undo: { depth: 0, redoDepth: 0 },
    session: {} as never, stale: false, fetchedAt: 0, warnings: [], openEpoch: 'e0e0e0e0e0e0e0e0',
    project: { id: 'p', name: 'Song', tempo: 120, meter: { num: 4, den: 4 }, decks: [{ id: 'loop-a', vcaDb: 0, scenes }], meta: {}, data: {} },
  };
}

interface Fake extends AbletonCoreSource {
  rendered: string[];
}

/** A 24-bit integer PCM WAV matching what the engine's track bounce writes (applyMasteringChain rejects float WAV). */
function writePcm24WavSync(file: string, interleaved: Float32Array, channels: number, sampleRate: number): void {
  const bytesPerSample = 3;
  const data = Buffer.alloc(interleaved.length * bytesPerSample);
  for (let i = 0; i < interleaved.length; i++) {
    const scaled = Math.round(interleaved[i] * 0x800000);
    const clamped = Math.max(-0x800000, Math.min(0x7fffff, scaled));
    const unsigned = clamped < 0 ? clamped + 0x1000000 : clamped;
    const off = i * bytesPerSample;
    data[off] = unsigned & 0xff;
    data[off + 1] = (unsigned >> 8) & 0xff;
    data[off + 2] = (unsigned >> 16) & 0xff;
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVE', 8, 'ascii');
  head.write('fmt ', 12, 'ascii');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(channels, 22);
  head.writeUInt32LE(sampleRate, 24);
  head.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  head.writeUInt16LE(channels * bytesPerSample, 32);
  head.writeUInt16LE(24, 34);
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([head, data]));
}

/** Every render writes a small WAV at half scale; `refuse` names tracks whose render fails, `resting` alternatives not chosen, `notes` gives MIDI, `gone` ends the project's turn at a refused render. */
function fake(d: CoreDocument | (() => CoreDocument | null), opts: { refuse?: string[]; why?: string; resting?: string[]; gone?: string; notes?: Record<string, number[]> } = {}): Fake {
  const dir = tmp();
  const rendered: string[] = [];
  return {
    rendered,
    document: typeof d === 'function' ? d : () => d,
    assertCurrent: () => {
      if (opts.gone) throw new Error(opts.gone);
    },
    bakedTracks: async (s) => new Set(s.tracks.map((x) => x.id).filter((id) => !opts.resting?.includes(id))),
    renderTrack: async (id) => {
      if (opts.refuse?.includes(id)) throw new Error(opts.why ?? 'its plug-in is not installed');
      rendered.push(id);
      const f = path.join(dir, `${id}.wav`);
      writePcm24WavSync(f, new Float32Array(2 * 480).fill(0.5), 2, 48_000);
      return { wavPath: f };
    },
    trackNotes: async (t) => {
      const pitches = opts.notes?.[t.id];
      return pitches ? [{ startTime: 0, endTime: 8, notes: pitches.map((p, i) => ({ pitch: p, startBeat: i, durationBeats: 1, velocity: 100, channel: 0 })) }] : null;
    },
  };
}

const manifestOf = (dir: string): AbletonExportManifest => JSON.parse(fs.readFileSync(path.join(dir, 'scene.json'), 'utf8')) as AbletonExportManifest;

describe('a scene or a project for Ableton Live', () => {
  it('a two-bar 4/4 scene with Lead WAV + MIDI and a Loop WAV plans one row, three columns, eight beats, no mix', async () => {
    const out = path.join(tmp(), 'Song - Verse (Ableton)');
    const s = scene('s1', 'Verse', 2, { num: 4, den: 4 }, [track('t1', 'Lead', SYNTH), track('t2', 'Loop', LOOPS, { audioClips: [{} as never] })]);
    const r = await writeAbletonBundle(fake(doc([s]), { notes: { t1: [60, 64] } }), 's1', { outputDir: out, appVersion: '6.0.1' });
    expect(r).toMatchObject({ success: true, outputDir: out, sceneCount: 1, trackCount: 2 });
    const m = manifestOf(out);
    expect(m.scenes[0]).toMatchObject({ name: 'Verse', bars: 2, tempoBpm: 120, timeSig: [4, 4], timeSignature: '4/4', key: 'A minor' });
    expect(m.scenes[0].tracks.map((t) => [t.name, t.layer, Boolean(t.audio), Boolean(t.midi), 'mix' in t])).toEqual([
      ['Lead', 'synths', true, true, false],
      ['Loop', 'loops', true, false, false],
    ]);
    const plan = planMaterialization(m, (rel) => path.join(out, rel));
    expect(plan.scenes).toEqual(['Verse']);
    expect(plan.tracks.map((t) => `${t.kind}:${t.name}`)).toEqual(['audio:Lead', 'midi:Lead MIDI', 'audio:Loop']);
    expect(plan.tracks.every((t) => t.mix === undefined)).toBe(true);
    expect(plan.clips.every((c) => c.lengthBeats === 8)).toBe(true);
    expect(plan.clips.find((c) => c.kind === 'midi')?.notes?.map((n) => n.pitch)).toEqual([60, 64]);
    for (const c of plan.clips.filter((c) => c.audioPath)) expect(fs.existsSync(c.audioPath as string)).toBe(true);
  });

  it('a project with a 6/8 scene in a 4/4 song: the scene meter is in the manifest and the MIDI file, and the length Live gets wrong is said', async () => {
    const out = path.join(tmp(), 'Song (Ableton)');
    const verse = scene('s1', 'Verse', 2, { num: 4, den: 4 }, [track('t1', 'Lead', SYNTH)]);
    const bridge = scene('s2', 'Bridge', 2, { num: 6, den: 8 }, [track('t3', 'Lead', SYNTH)]);
    const r = await writeAbletonBundle(fake(doc([verse, bridge]), { notes: { t1: [60], t3: [62] } }), null, { outputDir: out, appVersion: '6.0.1' });
    expect(r).toMatchObject({ success: true, sceneCount: 2 });
    expect(r.warnings).toEqual(['Scene "Bridge": it is in 6/8 and the project in 4/4, so Live makes its MIDI clips 8 beats long instead of 6. Set their end to 6 beats.']);
    const m = manifestOf(out);
    expect(m.scenes.map((s) => [s.name, s.timeSignature, s.timeSig])).toEqual([['Verse', '4/4', [4, 4]], ['Bridge', '6/8', [4, 4]]]);
    const plan = planMaterialization(m, (rel) => path.join(out, rel));
    expect(plan.scenes).toEqual(['Verse', 'Bridge']);
    expect(plan.tracks.map((t) => `${t.kind}:${t.name}`)).toEqual(['audio:Lead', 'midi:Lead MIDI']);
    const smf = fs.readFileSync(path.join(out, m.scenes[1].tracks[0].midi as string));
    // FF 58 04: numerator 6, denominator 2^3 = 8
    const at = smf.indexOf(Buffer.from([0xff, 0x58, 0x04]));
    expect([smf[at + 3], smf[at + 4]]).toEqual([6, 3]);
    expect(m.scenes.map((s) => s.tracks[0].audio?.split('/')[0])).toEqual(['01-Verse', '02-Bridge']);
  });

  it('a track that cannot be rendered is named with the reason; its notes and the other tracks are sent', async () => {
    const out = path.join(tmp(), 'b');
    const s = scene('s1', 'Verse', 2, { num: 4, den: 4 }, [track('t1', 'Lead', SYNTH), track('t2', 'Loop', LOOPS)]);
    const r = await writeAbletonBundle(fake(doc([s]), { refuse: ['t1'], notes: { t1: [60] } }), 's1', { outputDir: out, appVersion: 'x' });
    expect(r).toMatchObject({ success: true, warnings: ['Scene "Verse": the audio of "Lead" is not sent: its plug-in is not installed'] });
    expect(manifestOf(out).scenes[0].tracks.map((x) => [x.name, Boolean(x.audio), Boolean(x.midi)])).toEqual([['Lead', false, true], ['Loop', true, false]]);
  });

  it('what is not heard is not sent as sound: a muted track, one on a muted bus and an alternative at rest; their notes are', async () => {
    const out = path.join(tmp(), 'b');
    const quiet = { id: 'b', generatorType: 'synth', levelDb: 0, muted: true, soloed: false, chain: [] };
    const s = scene('s1', 'Verse', 2, { num: 4, den: 4 }, [
      track('t1', 'Muted', SYNTH, { muted: true }), track('t2', 'Bused', SYNTH, { busId: 'b' }), track('t3', 'Other take', SYNTH), track('t4', 'Heard', SYNTH),
    ], { buses: [quiet] });
    const source = fake(doc([s]), { resting: ['t3'], notes: { t1: [60] } });
    const r = await writeAbletonBundle(source, 's1', { outputDir: out, appVersion: 'x' });
    expect(source.rendered).toEqual(['t4']);
    expect(r.warnings).toEqual([
      'Scene "Verse": "Muted" is muted, so its audio is not sent.',
      'Scene "Verse": "Bused" is on a muted bus, so its audio is not sent.',
      'Scene "Verse": "Other take" is an alternative that is not chosen, so its audio is not sent.',
    ]);
    expect(manifestOf(out).scenes[0].tracks.map((x) => [x.name, Boolean(x.audio), Boolean(x.midi)])).toEqual([['Muted', false, true], ['Heard', true, false]]);
  });

  it("the bus's and the scene's fader are in the sound: -6 dB and -6 dB make half scale an eighth", async () => {
    const out = path.join(tmp(), 'b');
    const bus = { id: 'b', generatorType: 'synth', levelDb: -6.0206, muted: false, soloed: false, chain: [] };
    const s = scene('s1', 'Verse', 2, { num: 4, den: 4 }, [track('t1', 'Bused', SYNTH, { busId: 'b' }), track('t2', 'Alone', SYNTH)], { buses: [bus], levelDb: -6.0206 });
    expect((await writeAbletonBundle(fake(doc([s])), 's1', { outputDir: out, appVersion: 'x' })).warnings).toEqual([]);
    const peaks = manifestOf(out).scenes[0].tracks.map((x) => {
      const reader = new WavReader(path.join(out, x.audio as string));
      try {
        return Math.max(...reader.read(0, reader.info.frames));
      } finally {
        reader.close();
      }
    });
    expect(peaks[0]).toBeCloseTo(0.125, 3);
    expect(peaks[1]).toBeCloseTo(0.25, 3);
  });

  it.each([
    ['another project was opened', { refuse: ['t1'], gone: 'Another project was opened while the export ran, so nothing was exported.' }, /^Another project was opened/],
    ['the disk is full', { refuse: ['t1'], why: 'Not enough free disk space to render this scene.' }, /^Not enough free disk space to export to Ableton Live/],
  ])('%s: the export ends there, and nothing is written', async (_case, opts, words) => {
    const root = tmp();
    const s = scene('s1', 'Verse', 2, { num: 4, den: 4 }, [track('t1', 'Lead', SYNTH), track('t2', 'Loop', LOOPS)]);
    const source = fake(doc([s]), { ...opts, notes: { t1: [60] } });
    const r = await writeAbletonBundle(source, 's1', { outputDir: path.join(root, 'b'), appVersion: 'x' });
    expect(r).toMatchObject({ success: false, error: expect.stringMatching(words) });
    expect(source.rendered).toEqual([]);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('nothing rendered and no notes: the export fails and publishes nothing, no staging left', async () => {
    const root = tmp();
    const out = path.join(root, 'none');
    const s = scene('s1', 'Verse', 2, { num: 4, den: 4 }, [track('t1', 'Diva', SYNTH)]);
    const r = await writeAbletonBundle(fake(doc([s]), { refuse: ['t1'] }), 's1', { outputDir: out, appVersion: 'x' });
    expect(r).toMatchObject({ success: false, error: expect.stringMatching(/^Nothing was exported: no track is heard or has notes[.] .*its plug-in is not installed/) });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('an edit during the export: nothing is written and the bundle from before stays', async () => {
    const root = tmp();
    const out = path.join(root, 'b');
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'scene.json'), '{"previous":true}');
    const s = scene('s1', 'Verse', 2, { num: 4, den: 4 }, [track('t1', 'Lead', SYNTH)]);
    let reads = 0;
    const r = await writeAbletonBundle(fake(() => doc([s], ++reads === 1 ? 7 : 8)), 's1', { outputDir: out, appVersion: 'x' });
    expect(r).toMatchObject({ success: false, error: expect.stringMatching(/^The project was changed while the export ran/) });
    expect(fs.readFileSync(path.join(out, 'scene.json'), 'utf8')).toBe('{"previous":true}');
    expect(fs.readdirSync(root)).toEqual(['b']);
  });

  it('a re-export replaces the folder (no stale files); an unknown scene and no project refuse in words', async () => {
    const out = path.join(tmp(), 'b');
    fs.mkdirSync(path.join(out, 'old'), { recursive: true });
    fs.writeFileSync(path.join(out, 'old', 'stale.wav'), 'x');
    const s = scene('s1', 'Verse', 2, { num: 4, den: 4 }, [track('t1', 'Lead', SYNTH)]);
    expect((await writeAbletonBundle(fake(doc([s])), 's1', { outputDir: out, appVersion: 'x' })).success).toBe(true);
    expect(fs.existsSync(path.join(out, 'old'))).toBe(false);
    expect(await writeAbletonBundle(fake(doc([s])), 'nope', { outputDir: out, appVersion: 'x' })).toMatchObject({ success: false, error: expect.stringMatching(/no longer in the project/) });
    expect(await writeAbletonBundle(fake(() => null), null, { outputDir: out, appVersion: 'x' })).toMatchObject({ success: false, error: 'No project is open.' });
    expect(await writeAbletonBundle(fake(doc([])), null, { outputDir: out, appVersion: 'x' })).toMatchObject({ success: false, error: 'The project has no scenes to export.' });
  });

  it('duplicate names are made unique before the planner (separate Live columns), and bus effects are named as not rebuilt', async () => {
    const out = path.join(tmp(), 'b');
    const s = scene('s1', 'Verse', 2, { num: 4, den: 4 }, [track('t1', 'Lead', SYNTH), track('t2', 'Lead', SYNTH)], {
      buses: [{ id: 'b', generatorType: 'synth', levelDb: 0, muted: false, soloed: false, chain: [{ type: 'vst3', id: 'x', enabled: true, fields: {} }] }],
    });
    const r = await writeAbletonBundle(fake(doc([s])), 's1', { outputDir: out, appVersion: 'x' });
    expect(r.warnings).toEqual([
      'Scene "Verse": another track is named "Lead" too; this one is sent as "Lead (2)".',
      'Scene "Verse": the effects on its buses are not sent; each track is sent as it is before them.',
    ]);
    const plan = planMaterialization(manifestOf(out), (rel) => path.join(out, rel));
    expect(plan.tracks.map((t) => t.name)).toEqual(['Lead', 'Lead (2)']);
  });

  it('layers follow the owner panel; an unowned audio-only track is a stem', () => {
    expect(abletonLayerOf(track('a', 'A', '@signalsandsorcery/drum-generator'))).toBe('drums');
    expect(abletonLayerOf(track('b', 'B', LOOPS))).toBe('loops');
    expect(abletonLayerOf(track('c', 'C', null, { audioClips: [{} as never] }))).toBe('stems');
    expect(abletonLayerOf(track('d', 'D', 'some-other-panel'))).toBe('synths');
    expect(uniqueTrackNames('S', ['a', 'A', 'a (2)']).names).toEqual(['a', 'A (3)', 'a (2)']);
  });
});
