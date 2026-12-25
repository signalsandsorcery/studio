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
    if (tool.command !== 'the-tool' || what !== 'decode') throw Error(`asked for ${tool.command} ${what}`);
    decoded.push(input);
    const sound = fs.readFileSync(input, 'utf8');
    if (sound === 'broken') return { code: 1, stdout: '', stderr: '{"type":"error","code":"AUDIO_FILE_ERROR","message":"\\"hat.flac\\" is damaged at 1.5 seconds."}', timedOut: false, aborted: false };
    fs.writeFileSync(output, `wav of ${sound}`);
    return { code: 0, stdout: '{}', stderr: '', timedOut: false, aborted: false };
  },
}));

import { soundFileForEngine, withEngineSounds } from '../sound-file-for-engine';
import { heldByAnotherProgram } from './fixtures/held-file';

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
