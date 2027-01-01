/** @jest-environment node */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let userData: string;
const decoded: string[] = [];
jest.mock('../../../shared/paths', () => ({ getConsistentUserDataPath: (): string => userData }));
jest.mock('../audio-tool-installer', () => ({ AudioToolInstallerService: { getBinaryPath: () => 'the-tool' } }));
jest.mock('../arranger/audio-tool-master', () => ({
  ...(jest.requireActual('../arranger/audio-tool-master') as object),
  // The tool: a WAV beside the file, or its sentence.
  runAudioTool: async (tool: { command: string }, args: string[]) => {
    const [what, , input, , output] = args;
    if (what === 'convert' && tool.command === 'the-tool') return convert(args);
    if (tool.command !== 'the-tool' || what !== 'decode') throw Error(`asked for ${tool.command} ${what}`);
    decoded.push(input);
    const sound = fs.readFileSync(input, 'utf8');
    if (sound === 'broken') return { code: 1, stdout: '', stderr: '{"type":"error","code":"AUDIO_FILE_ERROR","message":"\\"hat.flac\\" is damaged at 1.5 seconds."}', timedOut: false, aborted: false };
    fs.writeFileSync(output, `wav of ${sound}`);
    return { code: 0, stdout: '{}', stderr: '', timedOut: false, aborted: false };
  },
}));

import { previewFileAtRate, soundFileForEngine, withEngineSounds } from '../sound-file-for-engine';
import { heldByAnotherProgram } from './fixtures/held-file';

const converted: string[][] = [];
let convertFails = false;
function convert(args: string[]): { code: number; stdout: string; stderr: string; timedOut: boolean; aborted: boolean } {
  converted.push(args);
  fs.writeFileSync(args[4], convertFails ? 'half' : `converted ${converted.length}`);
  return { code: convertFails ? 1 : 0, stdout: '{}', stderr: convertFails ? 'no room' : '', timedOut: false, aborted: false };
}

describe('a sound to audition, at the rate of the device', () => {
  /** The head of a WAV, with the chunk that engine renders put before the format when `junk` is set. */
  const wav = (name: string, rate: number, junk = false): string => {
    const fmt = Buffer.alloc(24);
    fmt.write('fmt ');
    fmt.writeUInt32LE(16, 4);
    fmt.writeUInt16LE(1, 8);
    fmt.writeUInt16LE(2, 10);
    fmt.writeUInt32LE(rate, 12);
    fmt.writeUInt32LE(rate * 4, 16);
    fmt.writeUInt16LE(4, 20);
    fmt.writeUInt16LE(16, 22);
    const before = junk ? Buffer.concat([Buffer.from('JUNK'), Buffer.from([52, 0, 0, 0]), Buffer.alloc(52)]) : Buffer.alloc(0);
    const file = path.join(userData, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.concat([Buffer.from('RIFF\0\0\0\0WAVE'), before, fmt, Buffer.from('data\0\0\0\0')]));
    return file;
  };
  /** An AIFF written by hand from the format's description; the sound may stand before the format. */
  const RATES: Record<number, string> = { 44100: '400eac44000000000000', 48000: '400ebb80000000000000', 96000: '400fbb80000000000000' };
  const aiff = (name: string, rate: number, kind: { type?: string; soundFirst?: boolean } = {}): string => {
    const chunk = (id: string, body: Buffer): Buffer => {
      const size = Buffer.alloc(4);
      size.writeUInt32BE(body.length);
      return Buffer.concat([Buffer.from(id), size, body, Buffer.alloc(body.length % 2)]);
    };
    const comm = chunk('COMM', Buffer.concat([Buffer.from([0, 2, 0, 0, 0, 4, 0, 16]), Buffer.from(RATES[rate], 'hex'), ...(kind.type === 'AIFC' ? [Buffer.from('sowt\0\0')] : [])]));
    const sound = chunk('SSND', Buffer.alloc(200_001)); // an odd length, so a pad byte follows
    const body = Buffer.concat([Buffer.from(kind.type ?? 'AIFF'), chunk('NAME', Buffer.from('a loop')), ...(kind.soundFirst ? [sound, comm] : [comm, sound])]);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(body.length);
    const file = path.join(userData, name);
    fs.writeFileSync(file, Buffer.concat([Buffer.from('FORM'), size, body]));
    return file;
  };
  const previews = (): string[] => fs.readdirSync(path.join(userData, 'audio', 'preview'));
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  let quiet: { mockRestore: () => void };
  beforeEach(() => {
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'previews-'));
    converted.length = 0;
    convertFails = false;
    quiet = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    quiet.mockRestore();
    fs.rmSync(userData, { recursive: true, force: true });
  });

  it('a WAV of the same rate is played itself, and nothing is written', async () => {
    for (const file of [wav('same.wav', 48000), wav('render.wav', 48000, true)]) expect(await previewFileAtRate(file, 48000)).toBe(file);
    expect(converted).toEqual([]);
    expect(fs.existsSync(path.join(userData, 'audio'))).toBe(false);
  });

  it('a WAV of another rate has one copy for each rate and state of the file', async () => {
    const file = wav('loop.wav', 44100);
    const [first, same] = await Promise.all([previewFileAtRate(file, 48000), previewFileAtRate(file, 48000)]);
    expect(path.dirname(first)).toBe(path.join(userData, 'audio', 'preview'));
    expect([same, await previewFileAtRate(file, 48000), converted.length]).toEqual([first, first, 1]);
    expect(converted[0].slice(5)).toEqual(['--sample-rate', '48000', '--bit-depth', '32']);
    expect(await previewFileAtRate(file, 96000)).not.toBe(first);
    fs.utimesSync(file, old, old);
    expect(await previewFileAtRate(file, 48000)).not.toBe(first);
    expect(converted).toHaveLength(3);
  });

  it.each([
    ['loop.aiff', {}], ['loop.AIF', {}], ['compressed.aif', { type: 'AIFC' }], ['sound-first.aiff', { soundFirst: true }], ['an-aiff-named.wav', {}],
  ])('an AIFF of another rate (%s) gets a copy at the rate of the device; one of the same rate is played itself', async (name, kind) => {
    const file = aiff(name, 44100, kind);
    expect(await previewFileAtRate(file, 44100)).toBe(file);
    expect(converted).toEqual([]);
    const copy = await previewFileAtRate(file, 48000);
    expect(path.dirname(copy)).toBe(path.join(userData, 'audio', 'preview'));
    expect(path.extname(copy)).toBe('.wav');
    expect(converted).toEqual([expect.arrayContaining(['convert', file, '48000'])]);
  });

  it('a damaged AIFF is played itself: cut in its head, without a format, or only named so', async () => {
    const whole = fs.readFileSync(aiff('whole.aiff', 44100));
    const files = { cut: whole.subarray(0, 40), none: Buffer.from('FORM\0\0\0\x04AIFF'), empty: Buffer.alloc(0), text: Buffer.from('not a sound at all, but long enough') };
    for (const [name, bytes] of Object.entries(files)) {
      const file = path.join(userData, `${name}.aiff`);
      fs.writeFileSync(file, bytes);
      expect(await previewFileAtRate(file, 48000)).toBe(file);
    }
    expect(converted).toEqual([]);
  });

  it('a decoded FLAC keeps its copy, though its time moves with every use', async () => {
    const file = wav('audio/decoded/abc.wav', 44100);
    const first = await previewFileAtRate(file, 48000);
    fs.utimesSync(file, old, old);
    expect([await previewFileAtRate(file, 48000), converted.length]).toEqual([first, 1]);
  });

  it('a copy goes when it was not used for a day, and the old folder that projects name is left alone', async () => {
    const unused = await previewFileAtRate(wav('a.wav', 44100), 48000);
    const kept = wav('audio/resampled/0123456789ab.wav', 48000);
    for (const file of [unused, kept]) fs.utimesSync(file, old, old);
    const next = await previewFileAtRate(wav('b.wav', 44100), 48000);
    expect(previews()).toEqual([path.basename(next)]);
    expect(fs.existsSync(kept)).toBe(true);
  });

  it('when the copy cannot be made the file itself is played, and no half copy passes for a whole one', async () => {
    const file = wav('full-disk.wav', 44100);
    convertFails = true;
    expect(await previewFileAtRate(file, 48000)).toBe(file);
    convertFails = false;
    expect(fs.readFileSync(await previewFileAtRate(file, 48000), 'utf8')).toBe('converted 2');
  });

  it.each([0, -1, NaN])('a device rate of %s, or a file that is no WAV, changes nothing', async (rate) => {
    const file = wav('any.wav', 44100);
    expect(await previewFileAtRate(file, rate)).toBe(file);
    expect(await previewFileAtRate('/x/loop.aiff', 48000)).toBe('/x/loop.aiff');
  });
});

describe('a sound file for the engine', () => {
  let hat: string;
  beforeEach(() => {
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'sounds-'));
    hat = path.join(userData, 'hat.FLAC');
    fs.writeFileSync(hat, 'one');
    decoded.length = 0;
  });
  afterEach(() => fs.rmSync(userData, { recursive: true, force: true }));

  it('a FLAC is a WAV, written once for each state of the file, also when two ask at the same time', async () => {
    const [first, same] = await Promise.all([soundFileForEngine(hat), soundFileForEngine(hat)]);
    expect(path.extname(first)).toBe('.wav');
    expect(fs.readFileSync(first, 'utf8')).toBe('wav of one');
    expect([same, await soundFileForEngine(hat), decoded.length]).toEqual([first, first, 1]);
    fs.writeFileSync(hat, 'another');
    expect(fs.readFileSync(await soundFileForEngine(hat), 'utf8')).toBe('wav of another');
  });

  it('other files stay as they are, and a FLAC that is not there is for its reader to say', async () => {
    expect(await soundFileForEngine('/x/kick.wav')).toBe('/x/kick.wav');
    expect(await soundFileForEngine('/x/none.flac')).toBe('/x/none.flac');
    expect(decoded).toEqual([]);
  });

  /** One second of stereo sound, as far as the check reads it. */
  const sound = (kind: string): Buffer => {
    const chunk = (name: string, body: Buffer): Buffer => {
      const head = Buffer.alloc(8);
      head.write(name, 'latin1');
      if (kind === 'WAV') head.writeUInt32LE(body.length, 4);
      else head.writeUInt32BE(body.length, 4);
      return Buffer.concat([head, body]);
    };
    const all = Buffer.alloc(192_000, 1);
    return kind === 'WAV'
      ? chunk('RIFF', Buffer.concat([Buffer.from('WAVE'), chunk('fmt ', Buffer.alloc(16)), chunk('data', all)]))
      : chunk('FORM', Buffer.concat([Buffer.from('AIFF'), chunk('COMM', Buffer.alloc(18)), chunk('SSND', all)]));
  };

  it.each(['WAV', 'AIFF'])('a %s that is still being written is refused by name, and used when it is whole', async (kind) => {
    const file = path.join(userData, `beat.${kind.toLowerCase()}`);
    const whole = sound(kind);
    fs.writeFileSync(file, whole.subarray(0, whole.length / 2));
    for (const call of [() => soundFileForEngine(file), () => withEngineSounds('audio.addClip', { filePath: file }), () => withEngineSounds('sampler.setMultiZone', { zones: [{ samplePath: file }] })]) {
      await expect(call()).rejects.toThrow(/^"beat\.\w+" is not whole yet: (49|50) percent of its sound is there\. If it is still being copied/);
    }
    fs.writeFileSync(file, whole);
    expect(await soundFileForEngine(file)).toBe(file);
    // An old one is all there is of it.
    fs.writeFileSync(file, whole.subarray(0, whole.length / 2));
    fs.utimesSync(file, new Date(), new Date(Date.now() - 120_000));
    expect(await soundFileForEngine(file)).toBe(file);
  });

  it('a WAV that never says its length, one with a few bytes less, and one that is no sound are for their reader', async () => {
    const file = path.join(userData, 'beat.wav');
    const whole = sound('WAV');
    const says = (size: number): Buffer => {
      const open = Buffer.from(whole);
      open.writeUInt32LE(size, whole.indexOf('data') + 4);
      return open.subarray(0, 9_000);
    };
    for (const bytes of [says(0xffffffff), says(0x7ffff000), says(0x7fffffff), says(0), whole.subarray(0, whole.length - 500), Buffer.from('no sound'), Buffer.alloc(0)]) {
      fs.writeFileSync(file, bytes);
      expect(await soundFileForEngine(file)).toBe(file);
    }
    fs.writeFileSync(file, says(0x7fffefff));
    await expect(soundFileForEngine(file)).rejects.toThrow('is not whole yet: 0 percent');
  });

  (process.platform === 'win32' ? it : it.skip).each(['beat.wav', 'beat.flac'])('%s, which another program has for a moment, is waited for', async (name) => {
    const file = path.join(userData, name);
    fs.writeFileSync(file, 'sound');
    const held = await heldByAnotherProgram(file, 'None');
    setTimeout(() => void held.letGo(), 700);
    fs.readFileSync(await soundFileForEngine(file));
    await held.letGo();
  }, 20_000);

  it('a damaged FLAC is refused in the tool\'s words, and asked again next time', async () => {
    fs.writeFileSync(hat, 'broken');
    await expect(soundFileForEngine(hat)).rejects.toThrow('"hat.flac" is damaged at 1.5 seconds.');
    await expect(soundFileForEngine(hat)).rejects.toThrow('is damaged');
    expect(decoded.length).toBe(2);
  });

  it('a WAV that nobody used for a day goes when the next is written', async () => {
    const old = await soundFileForEngine(hat);
    const recent = path.join(path.dirname(old), 'recent.wav');
    fs.writeFileSync(recent, '');
    const before = new Date(Date.now() - 25 * 60 * 60 * 1000);
    fs.utimesSync(old, before, before);
    fs.writeFileSync(hat, 'new');
    await soundFileForEngine(hat);
    expect([fs.existsSync(old), fs.existsSync(recent)]).toEqual([false, true]);
  });

  it('what an earlier run left is gone with the first sound of the next, a WAV too', async () => {
    const [old, recent] = [await soundFileForEngine(hat), path.join(userData, 'audio', 'decoded', 'recent.wav')];
    fs.writeFileSync(recent, '');
    const before = new Date(Date.now() - 25 * 60 * 60 * 1000);
    fs.utimesSync(old, before, before);
    await jest.isolateModulesAsync(async () => {
      const again = await import('../sound-file-for-engine');
      expect(await again.soundFileForEngine('/x/kick.wav')).toBe('/x/kick.wav');
      for (let i = 0; i < 100 && fs.existsSync(old); i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect([fs.existsSync(old), fs.existsSync(recent)]).toEqual([false, true]);
  });

  it('every engine call that takes a sound gets the WAV: a clip, an import, a drum, each zone of an instrument', async () => {
    const wav = await soundFileForEngine(hat);
    expect(await withEngineSounds('audio.import', { filePath: hat })).toEqual({ filePath: wav });
    expect(await withEngineSounds('audio.addClip', { trackId: 't', filePath: hat, position: 1 })).toEqual({ trackId: 't', filePath: wav, position: 1 });
    expect(await withEngineSounds('sampler.setSingleSound', { samplePath: hat })).toEqual({ samplePath: wav });
    expect(await withEngineSounds('sampler.setMultiZone', { zones: [{ samplePath: hat, rootKey: 60 }, { samplePath: '/x/a.wav', rootKey: 72 }] }))
      .toEqual({ zones: [{ samplePath: wav, rootKey: 60 }, { samplePath: '/x/a.wav', rootKey: 72 }] });
    expect(await withEngineSounds('project.save', { filePath: hat })).toEqual({ filePath: hat });
  });
});
