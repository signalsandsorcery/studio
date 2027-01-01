/**
 * @jest-environment node
 *
 * S-877 (D-694 / D-698): the stempack/0 exporter. The FLAC encoder against an independent decoder (CRCs + MD5), the
 * role table, the timeline from an arrangement, and whole packages: the JSON Schema (Ajv 2020, strict), the
 * cross-member rules, equal stem lengths at 48 kHz, sections covering the timeline, Σ decoded stems at their gains =
 * the decoded fallback mix within the export's null tolerance (−60 dB), and the reference validator when it is built.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FlacFileWriter, quantize24 } from '../flac-encoder';
import {
  STEMPACK_FALLBACK_ROLE,
  STEMPACK_RATE,
  STEMPACK_ROLE_OF_LAYER_ROLE,
  frameOfQn,
  makeIdMinter,
  stempackCrossMemberErrors,
  stempackRoleOfBus,
  stempackRoleOfLayer,
  stempackTimeline,
  stempackTitleOf,
  uniqueStemLabels,
  writeStempack,
  type StempackManifest,
  type StempackTimelineInput,
} from '../stempack-export';
import { decodeFlac } from './flac-decode-fixture';
import { STEMPACK_REPO, runStempackValidate, stempackCli, stempackSchemaValidator, writeFloatWavSync, writeStemsAndMix } from './stempack-fixtures';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's877-stempack-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const TIMELINE: StempackTimelineInput = {
  bpm: 93,
  pickupBars: 1,
  sections: [
    { instanceId: 'arr:i1', label: 'Intro', lengthBars: 2, meter: { num: 4, den: 4 }, sceneId: 'sc_a' },
    { instanceId: 'arr:i2', label: 'Verse', lengthBars: 3, meter: { num: 3, den: 4 }, sceneId: 'sc_b' },
    { instanceId: 'arr:i3', label: 'Verse (2)', lengthBars: 1, meter: { num: 6, den: 8 }, sceneId: 'sc_b' },
    { instanceId: 'arr:i4', label: 'Outro', lengthBars: 2, meter: { num: 4, den: 4 }, sceneId: 'sc_c' },
  ],
};

describe('the FLAC encoder', () => {
  it('writes streams an independent decoder reads back sample-exact (CRCs and MD5 checked)', () => {
    const cases: Array<{ name: string; ch: number; frames: number; gen: (f: number, c: number) => number }> = [
      { name: 'stereo-sines', ch: 2, frames: 4096 * 3 + 123, gen: (f, c) => 0.5 * Math.sin(f * 0.013 * (c + 1)) },
      { name: 'mono', ch: 1, frames: 5000, gen: (f) => 0.3 * Math.sin(f * 0.2) },
      { name: 'silence', ch: 2, frames: 9000, gen: () => 0 },
      { name: 'tiny', ch: 2, frames: 3, gen: (f, c) => (f + c) * 0.1 },
      { name: 'noise-and-full-scale', ch: 2, frames: 6000, gen: (f, c) => (f % 97 === 0 ? (c ? -1 : 1) : Math.sin(f * 7.1 + c * 3.3) * 0.99) },
      { name: 'equal-channels', ch: 2, frames: 4096, gen: (f) => 0.25 * Math.sin(f * 0.05) },
    ];
    for (const k of cases) {
      const file = path.join(dir, `${k.name}.flac`);
      const w = new FlacFileWriter(file, { sampleRate: 48000, channels: k.ch, totalFrames: k.frames });
      const buf = new Float32Array(k.frames * k.ch);
      for (let f = 0; f < k.frames; f++) for (let c = 0; c < k.ch; c++) buf[f * k.ch + c] = k.gen(f, c);
      // odd chunk sizes, across block boundaries
      for (let at = 0; at < k.frames; at += 1777) w.write(buf.subarray(at * k.ch, Math.min(k.frames, at + 1777) * k.ch));
      const rep = w.close();
      expect(rep.frames).toBe(k.frames);
      expect(rep.bytes).toBe(fs.statSync(file).size);
      const d = decodeFlac(file);
      expect(d).toMatchObject({ sampleRate: 48000, channels: k.ch, bitsPerSample: 24, totalFrames: k.frames, md5Ok: true });
      for (let c = 0; c < k.ch; c++) {
        expect(d.samples[c].length).toBe(k.frames);
        for (let f = 0; f < k.frames; f++) {
          if (d.samples[c][f] !== quantize24(buf[f * k.ch + c])) throw new Error(`${k.name}: frame ${f} ch ${c}: ${d.samples[c][f]} vs ${quantize24(buf[f * k.ch + c])}`);
        }
      }
    }
  });

  it('pads a short input with silence, refuses more frames than declared, and counts clamped samples', () => {
    const file = path.join(dir, 'pad.flac');
    const w = new FlacFileWriter(file, { sampleRate: 48000, channels: 2, totalFrames: 5000 });
    w.write(new Float32Array([1.5, -2, 0.5, 0.5]));
    expect(() => w.write(new Float32Array(5000 * 2))).toThrow(/more than the 5000 frames/);
    expect(w.close().clippedSamples).toBe(2);
    const d = decodeFlac(file);
    expect(d.samples[0].length).toBe(5000);
    expect([d.samples[0][0], d.samples[1][0]]).toEqual([2 ** 23 - 1, -(2 ** 23)]);
    expect(d.samples[0].slice(2).every((v) => v === 0)).toBe(true);
    // never over an existing file
    expect(() => new FlacFileWriter(file, { sampleRate: 48000, channels: 2, totalFrames: 1 })).toThrow();
  });
});

describe('roles: the S&S layer role and panel to the stempack role', () => {
  it('maps every export role (export SPEC "Score") to a stempack role of the closed list', () => {
    const exportRoles = ['kicks', 'snares', 'hats', 'perc', 'cymbals', 'drums', 'bass', '808s', 'keys', 'pads', 'chords', 'strings', 'brass', 'winds', 'plucked', 'atmospheres', 'lead', 'arp', 'bells', 'vocals', 'fx'];
    expect(Object.keys(STEMPACK_ROLE_OF_LAYER_ROLE).sort()).toEqual([...exportRoles].sort());
    for (const r of exportRoles) expect(['drums', 'percussion', 'bass', 'harmony', 'lead', 'vocal', 'fx', 'ambience']).toContain(STEMPACK_ROLE_OF_LAYER_ROLE[r]);
  });

  it('a layer: its role, else its panel, else x-other; a bus: its layers\' one role, else its panel', () => {
    expect(stempackRoleOfLayer('kicks', null)).toBe('drums');
    expect(stempackRoleOfLayer('perc', null)).toBe('percussion');
    expect(stempackRoleOfLayer('vocals', '@signalsandsorcery/loops')).toBe('vocal');
    expect(stempackRoleOfLayer('unclassified', '@signalsandsorcery/text2voice-generator')).toBe('vocal');
    expect(stempackRoleOfLayer(null, '@signalsandsorcery/loops')).toBe('x-loops');
    expect(stempackRoleOfLayer(null, null)).toBe(STEMPACK_FALLBACK_ROLE);
    expect(stempackRoleOfBus(['kicks', 'hats', null], '@signalsandsorcery/loops')).toBe('drums');
    expect(stempackRoleOfBus(['pads', 'lead'], '@signalsandsorcery/synth-generator')).toBe('lead');
    expect(stempackRoleOfBus(['pads', 'lead'], 'sas-panel-x')).toBe('x-other');
    expect(stempackRoleOfBus([], '@signalsandsorcery/bass-generator')).toBe('bass');
  });
});

describe('the timeline from the arrangement', () => {
  it('sections in playing order, the pickup in the first, frames on the absolute 48 kHz grid, meters on section starts', () => {
    const { timeline, sections, timelineFrames } = stempackTimeline(TIMELINE);
    expect(timeline).toEqual({
      sampleRate: 48000,
      tempo: [{ atBar: 0, bpm: 93 }],
      meters: [
        { atBar: 0, num: 4, den: 4 },
        { atBar: 3, num: 3, den: 4 },
        { atBar: 6, num: 6, den: 8 },
        { atBar: 7, num: 4, den: 4 },
      ],
      pickupBars: 1,
      tailFrames: 0,
    });
    expect(sections.map((s) => [s.id, s.bars])).toEqual([['intro', 3], ['verse', 3], ['verse-2', 1], ['outro', 2]]);
    // contiguous, covering the whole timeline, each within 1 frame of its nominal length
    let at = 0;
    for (const s of sections) {
      expect(s.extensions.sas.startFrame).toBe(at);
      at += s.frames;
    }
    expect(at).toBe(timelineFrames);
    expect(timelineFrames).toBe(frameOfQn(3 * 4 + 3 * 3 + 1 * 3 + 2 * 4, 93));
    expect(sections.map((s) => s.extensions.sas.instanceId)).toEqual(['arr:i1', 'arr:i2', 'arr:i3', 'arr:i4']);
  });

  it('refuses what the format cannot carry', () => {
    expect(() => stempackTimeline({ ...TIMELINE, sections: [] })).toThrow(/^STEMPACK_EMPTY/);
    expect(() => stempackTimeline({ ...TIMELINE, bpm: 0 })).toThrow(/^STEMPACK_TEMPO/);
    expect(() => stempackTimeline({ ...TIMELINE, sections: [{ instanceId: 'x', label: 'Odd', lengthBars: 1, meter: { num: 5, den: 3 } }] })).toThrow(/^STEMPACK_METER/);
  });

  it('ids: slugs of the labels, unique, matching the format\'s pattern', () => {
    const mint = makeIdMinter('stem');
    expect(['Drums', 'Drums', 'Kick (Verse) ü', '***', 'Bass'].map(mint)).toEqual(['drums', 'drums-2', 'kick-verse-u', 'stem', 'bass']);
  });
});

/** Decode a package's stems at their gains and its fallback mix; the worst |Σ − mix| in dBFS. */
function packageResidualDbfs(folder: string, m: StempackManifest): number {
  const mix = decodeFlac(path.join(folder, m.fallback.mixes[0].file));
  const sum = [new Float64Array(m.fallback.mixes[0].frames), new Float64Array(m.fallback.mixes[0].frames)];
  for (const s of m.stems) {
    const d = decodeFlac(path.join(folder, s.source.file));
    const g = 10 ** (s.gainDb / 20);
    for (let c = 0; c < 2; c++) {
      const src = d.samples[s.channels === 1 ? 0 : c];
      for (let f = 0; f < src.length; f++) sum[c][f] += (src[f] / 2 ** 23) * g;
    }
  }
  let peak = 0;
  for (let c = 0; c < 2; c++) for (let f = 0; f < sum[c].length; f++) peak = Math.max(peak, Math.abs(sum[c][f] - mix.samples[c][f] / 2 ** 23));
  return peak === 0 ? -Infinity : 20 * Math.log10(peak);
}

/** The same form at a fast tempo (about 2 s of audio), so whole packages stay quick to encode and decode. */
const PACK: StempackTimelineInput = { ...TIMELINE, bpm: 900 };

describe('writeStempack: a whole package', () => {
  jest.setTimeout(60_000);
  const labels = ['Drums', 'Bass', 'Pads', 'Vox (Verse)'];

  async function make(opts: { frames?: number; rate?: number; amp?: number; owner?: string | null } = {}) {
    const timelineFrames = stempackTimeline(PACK).timelineFrames;
    const rate = opts.rate ?? 48000;
    const frames = opts.frames ?? Math.round(((timelineFrames + 4800) * rate) / 48000);
    const src = writeStemsAndMix(dir, labels, frames, rate, opts.amp);
    const roles = ['drums', 'bass', 'harmony', 'vocal'] as const;
    return writeStempack({
      folder: path.join(dir, 'Song stempack'),
      title: 'Song',
      mixWav: src.mix,
      stems: labels.map((label, i) => ({ wavPath: src.stems[i], label, role: roles[i], sas: { busKey: `sc|p${i}` } })),
      timeline: PACK,
      owner: opts.owner,
      sas: { projectId: 'proj-1', arrangementId: 'arr-1' },
      resample: async (input, output, to) => {
        // a test resampler: linear interpolation to exactly round(N × to / from) frames (as `convert --quality best`)
        const { WavReader } = await import('../wav-stream');
        const r = new WavReader(input);
        const n = Math.round((r.info.frames * to) / r.info.sampleRate);
        const x = r.read(0, r.info.frames);
        r.close();
        const out = new Float32Array(n * 2);
        for (let f = 0; f < n; f++) {
          const t = (f * r.info.sampleRate) / to;
          const i = Math.floor(t);
          const a = t - i;
          for (let c = 0; c < 2; c++) out[f * 2 + c] = (x[i * 2 + c] ?? 0) * (1 - a) + (x[(i + 1) * 2 + c] ?? 0) * a;
        }
        writeFloatWavSync(output, out, 2, to);
      },
    });
  }

  it('validates against the JSON Schema and the cross-member rules; equal 48 kHz stems; sections cover the timeline; Σ stems = mix', async () => {
    const r = await make({ owner: 'Example Artist' });
    const m = JSON.parse(fs.readFileSync(r.manifestPath, 'utf8')) as StempackManifest;
    const validate = stempackSchemaValidator();
    expect(validate(m) ? [] : validate.errors).toEqual([]);
    expect(stempackCrossMemberErrors(m)).toEqual([]);
    expect(m).toMatchObject({ schema: 'stempack/0', formatVersion: '0.1.0', title: 'Song', rights: { owner: 'Example Artist' }, fallback: { equals: 'defaults' } });
    expect(Object.keys(m.extensions)).toEqual(['sas']);
    expect(m.extensions.sas).toMatchObject({ projectId: 'proj-1', arrangementId: 'arr-1', sourceSampleRate: 48000, nullTest: { pass: true } });
    expect(m.stems.map((s) => [s.id, s.role, s.channels, s.gainDb, s.defaultOn])).toEqual([
      ['drums', 'drums', 2, 0, true],
      ['bass', 'bass', 2, 0, true],
      ['pads', 'harmony', 2, 0, true],
      ['vox-verse', 'vocal', 2, 0, true],
    ]);
    // every stem and the mix: one continuous file of the render length, at 48 kHz
    const sectionFrames = m.sections.reduce((n, s) => n + s.frames * s.plays, 0);
    expect(sectionFrames).toBe(stempackTimeline(PACK).timelineFrames);
    expect(m.timeline.tailFrames).toBe(4800);
    for (const f of [...m.stems.map((s) => s.source), ...m.fallback.mixes]) {
      expect(f.frames).toBe(sectionFrames + m.timeline.tailFrames);
      const d = decodeFlac(path.join(r.folder, f.file));
      expect([d.sampleRate, d.totalFrames, d.samples[0].length, d.md5Ok]).toEqual([STEMPACK_RATE, f.frames, f.frames, true]);
    }
    // the files: every named one listed with its size and SHA-256
    for (const f of m.files) {
      const buf = fs.readFileSync(path.join(r.folder, f.path));
      expect(f.bytes).toBe(buf.length);
      expect(f.sha256).toBe(crypto.createHash('sha256').update(buf).digest('hex'));
    }
    expect(fs.readdirSync(r.folder).sort()).toEqual(['fallback', 'manifest.json', 'stems']);
    // face value: the stems at their gains sum to the fallback mix within the export's null tolerance (24-bit floor)
    expect(packageResidualDbfs(r.folder, m)).toBeLessThan(-60);
    expect(packageResidualDbfs(r.folder, m)).toBeLessThan(-120);
    expect(r.warnings).toEqual([]);
  });

  it('a render at 44.1 kHz is resampled to 48 kHz (all files the same length); no owner = no rights block', async () => {
    const r = await make({ rate: 44100 });
    expect(r.resampled).toBe(true);
    const m = r.manifest;
    expect(m.rights).toBeUndefined();
    expect(m.extensions.sas).toMatchObject({ sourceSampleRate: 44100 });
    expect(stempackCrossMemberErrors(m)).toEqual([]);
    const lengths = new Set([...m.stems.map((s) => s.source.frames), m.fallback.mixes[0].frames]);
    expect(lengths.size).toBe(1);
    expect(fs.existsSync(path.join(r.folder, '.resample'))).toBe(false);
    expect(packageResidualDbfs(r.folder, m)).toBeLessThan(-60);
  });

  it('a render shorter than the arrangement is padded with silence (tail 0) and said', async () => {
    const r = await make({ frames: 1000 });
    expect(r.manifest.timeline.tailFrames).toBe(0);
    expect(r.manifest.stems[0].source.frames).toBe(stempackTimeline(PACK).timelineFrames);
    expect(r.warnings.join(' ')).toMatch(/STEMPACK_PADDED/);
  });

  it('a stem over full scale is stored 2^-k lower with +k·6.02 dB gain (whole, restored at playback); a clipping mix and a mix that is not the sum are said', async () => {
    const r = await make({ amp: 0.9 });
    const m = r.manifest;
    expect(m.stems.every((s) => s.gainDb === 0)).toBe(true);
    // the sum of four 0.9-peak stems clips the mix (it cannot carry a gain): said, and the stems stay whole
    expect(r.warnings.join(' ')).toMatch(/MIX_CLIPPED/);
    const hot = path.join(dir, 'hot');
    fs.mkdirSync(hot);
    const frames = stempackTimeline(PACK).timelineFrames;
    const buf = new Float32Array(frames * 2).map((_, i) => 1.7 * Math.sin(i * 0.001));
    const quiet = new Float32Array(frames * 2).map((_, i) => 0.4 * Math.sin(i * 0.001));
    writeFloatWavSync(path.join(hot, 'hot.wav'), buf, 2, 48000);
    writeFloatWavSync(path.join(hot, 'quiet.wav'), quiet, 2, 48000);
    writeFloatWavSync(path.join(hot, 'mix.wav'), buf.map((v, i) => v + quiet[i] - 1.5 * Math.sin(i * 0.001)), 2, 48000);
    // the mix here is NOT the sum (hot + quiet − 1.5 sin): the null test says so
    const p = await writeStempack({
      folder: path.join(hot, 'pkg'),
      mixWav: path.join(hot, 'mix.wav'),
      stems: [{ wavPath: path.join(hot, 'hot.wav'), label: 'Hot', role: 'lead' }, { wavPath: path.join(hot, 'quiet.wav'), label: 'Quiet', role: 'harmony' }],
      timeline: PACK,
      sas: {},
    });
    expect(p.manifest.stems.map((s) => s.gainDb)).toEqual([6.020599913279624, 0]);
    expect(p.warnings.join(' ')).toMatch(/STEMPACK_NULL_TEST_FAILED/);
    expect(p.warnings.join(' ')).not.toMatch(/STEMPACK_STEM_CLIPPED/);
    const hotDecoded = decodeFlac(path.join(p.folder, p.manifest.stems[0].source.file));
    const g = 10 ** (p.manifest.stems[0].gainDb / 20);
    expect(Math.abs((hotDecoded.samples[0][1000] / 2 ** 23) * g - buf[2000])).toBeLessThan(1e-6);
  });

  it('refuses a source at another rate than the mix, and removes the folder it made', async () => {
    const src = writeStemsAndMix(dir, ['A'], 48000);
    writeFloatWavSync(path.join(dir, 'b.wav'), new Float32Array(44100 * 2), 2, 44100);
    const folder = path.join(dir, 'pkg');
    await expect(writeStempack({ folder, mixWav: src.mix, stems: [{ wavPath: src.stems[0], label: 'A', role: 'lead' }, { wavPath: path.join(dir, 'b.wav'), label: 'B', role: 'bass' }], timeline: PACK, sas: {} })).rejects.toThrow(/^STEMPACK_SOURCE/);
    expect(fs.existsSync(folder)).toBe(false);
    // never into a folder that exists
    fs.mkdirSync(folder);
    await expect(writeStempack({ folder, mixWav: src.mix, stems: [{ wavPath: src.stems[0], label: 'A', role: 'lead' }], timeline: PACK, sas: {} })).rejects.toThrow(/EEXIST/);
    expect(fs.existsSync(folder)).toBe(true);
  });

  it('a scanner that has the new manifest open for a second is waited for: the package is not thrown away', async () => {
    const src = writeStemsAndMix(dir, ['A'], 100_000), real = jest.requireActual<typeof import('fs')>('fs');
    const rename = real.renameSync;
    let busy = 4;
    const spy = jest.spyOn(real, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('manifest.json') && busy-- > 0) throw Object.assign(new Error('EBUSY: resource busy or locked, rename'), { code: 'EBUSY' });
      rename(from, to);
    });
    try {
      const r = await writeStempack({ folder: path.join(dir, 'pkg'), mixWav: src.mix, stems: [{ wavPath: src.stems[0], label: 'A', role: 'lead' }], timeline: PACK, sas: {} });
      expect(busy).toBe(-1);
      expect(JSON.parse(fs.readFileSync(r.manifestPath, 'utf8'))).toEqual(r.manifest);
      expect(fs.readdirSync(r.folder).sort()).toEqual(['fallback', 'manifest.json', 'stems']);
    } finally {
      spy.mockRestore();
    }
  });

  it('a cancel mid-package removes it', async () => {
    const src = writeStemsAndMix(dir, ['A', 'B'], 100_000);
    const abort = new AbortController();
    const folder = path.join(dir, 'pkg');
    const p = writeStempack({ folder, mixWav: src.mix, stems: [{ wavPath: src.stems[0], label: 'A', role: 'lead' }, { wavPath: src.stems[1], label: 'B', role: 'bass' }], timeline: PACK, sas: {}, signal: abort.signal, onProgress: (_f, what) => { if (/Encoding B/.test(what)) abort.abort(); } });
    await expect(p).rejects.toThrow(/^CANCELLED/);
    expect(fs.existsSync(folder)).toBe(false);
  });

  it('the copied schema is the format repo\'s, and the reference validator accepts the package (skipped when not built)', async () => {
    const src = path.join(STEMPACK_REPO, 'schema', 'stempack-0.schema.json');
    if (fs.existsSync(src)) expect(fs.readFileSync(path.join(__dirname, 'fixtures', 'stempack-0.schema.json'), 'utf8')).toBe(fs.readFileSync(src, 'utf8'));
    const cli = stempackCli();
    if (!cli) return; // the reference CLI is not built on this machine: the schema + cross-member checks above stand
    const r = await make({ owner: 'Example Artist' });
    const v = runStempackValidate(cli, r.folder);
    expect(v).toEqual({ ok: true, out: expect.any(String) });
    expect(v.out).toMatch(/: valid \(0 warnings\)/);
    expect(v.out).not.toMatch(/\b[EW]_[A-Z_]+ at /);
  });
});

describe('S-877 F4: the package title', () => {
  it('is the arrangement name when it is a real one', () => {
    expect(stempackTitleOf('Night Drive', 'Project X')).toBe('Night Drive');
    expect(stempackTitleOf('  Night Drive  ', 'Project X')).toBe('Night Drive');
  });
  it('falls back to the project name for the default "Arrangement" (or none), then to "Untitled"', () => {
    expect(stempackTitleOf('Arrangement', 'Project X')).toBe('Project X');
    expect(stempackTitleOf('', 'Project X')).toBe('Project X');
    expect(stempackTitleOf(null, ' Project X ')).toBe('Project X');
    expect(stempackTitleOf('Arrangement', '')).toBe('Untitled');
    expect(stempackTitleOf(undefined, undefined)).toBe('Untitled');
  });
});

describe('S-877 F5: stem labels unique within a package', () => {
  it('a shared label gets its scene; unshared labels are kept; a label still shared gets a number', () => {
    expect(uniqueStemLabels([{ label: 'Drums', scene: 'Intro' }, { label: 'Drums', scene: 'Verse' }, { label: 'bass (Intro)', scene: 'Intro' }])).toEqual(['Drums (Intro)', 'Drums (Verse)', 'bass (Intro)']);
    expect(uniqueStemLabels([{ label: 'Drums', scene: 'Verse' }, { label: 'Drums', scene: 'Verse' }, { label: 'Drums' }])).toEqual(['Drums (Verse)', 'Drums (Verse) 2', 'Drums']);
    expect(uniqueStemLabels([{ label: 'Keys' }, { label: 'Keys' }])).toEqual(['Keys', 'Keys 2']);
  });

  it('the written package carries the unique labels; the stem ids are minted from the labels as rendered', async () => {
    const src = writeStemsAndMix(dir, ['A', 'B', 'C'], 100_000);
    const r = await writeStempack({
      folder: path.join(dir, 'pkg'),
      mixWav: src.mix,
      stems: [
        { wavPath: src.stems[0], label: 'Drums', scene: 'Intro', role: 'drums' },
        { wavPath: src.stems[1], label: 'Drums', scene: 'Verse', role: 'drums' },
        { wavPath: src.stems[2], label: 'bass (Intro)', scene: 'Intro', role: 'bass' },
      ],
      timeline: PACK,
      sas: {},
    });
    expect(r.manifest.stems.map((x) => [x.id, x.label])).toEqual([['drums', 'Drums (Intro)'], ['drums-2', 'Drums (Verse)'], ['bass-intro', 'bass (Intro)']]);
    expect(stempackCrossMemberErrors(r.manifest)).toEqual([]);
    // F6: the files it reports are the manifest, the stems (by their unique labels) and the fallback mix
    expect(r.files.map((f) => [f.kind, f.label, path.relative(r.folder, f.path).split(path.sep).join('/')])).toEqual([
      ['stempack-manifest', 'Stem package manifest', 'manifest.json'],
      ['stempack-stem', 'Drums (Intro)', 'stems/drums.flac'],
      ['stempack-stem', 'Drums (Verse)', 'stems/drums-2.flac'],
      ['stempack-stem', 'bass (Intro)', 'stems/bass-intro.flac'],
      ['stempack-mix', 'Mix (fallback)', 'fallback/mix.flac'],
    ]);
  });
});
