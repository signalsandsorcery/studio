/**
 * @jest-environment node
 *
 * The Ableton bundle writer takes plain inputs; ableton-core-export.test.ts reads what it writes with the extension's
 * own planner.
 */
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { assignUniqueBases, makeManifest, publishBundle, sceneFolderName, writeBundleScene } from '../ableton-bundle';

const tmps: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ableton-bundle-'));
  tmps.push(d);
  return d;
};
afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('the bundle writer', () => {
  it('writes a scene from plain inputs: unique bases, audio + SMF + inline notes, empty tracks left out', async () => {
    const out = tmp();
    const wav = path.join(tmp(), 'lead.wav');
    fs.writeFileSync(wav, 'RIFF-bytes');
    const warnings: string[] = [];
    const entry = await writeBundleScene(
      out,
      {
        folder: sceneFolderName(0, 'Verse / A'),
        name: 'Verse / A',
        bars: 2,
        tempoBpm: 120,
        timeSig: [4, 4],
        timeSignature: '6/8',
        key: 'A minor',
        tracks: [
          { name: 'Lead', layer: 'synths', role: 'leads', audioSrc: wav, midiClips: [{ startTime: 4, endTime: 12, notes: [{ pitch: 60, startBeat: 1, durationBeats: 1, velocity: 100, channel: 0 }] }], mix: null },
          { name: 'lead', layer: 'loops', role: null, audioSrc: wav, midiClips: null, mix: { volume: 0.5, pan: 0 } },
          { name: 'Silent', layer: 'stems', role: null, audioSrc: null, midiClips: null, mix: null },
        ],
      },
      warnings
    );
    expect(sceneFolderName(0, 'Verse / A')).toMatch(/^01-/);
    expect(entry).toMatchObject({ name: 'Verse / A', bars: 2, tempoBpm: 120, timeSig: [4, 4], timeSignature: '6/8', key: 'A minor' });
    expect(entry.tracks.map((t) => [t.name, t.audio?.split('/').pop(), t.midi?.split('/').pop()])).toEqual([
      ['Lead', 'Lead.wav', 'Lead.mid'],
      ['lead', 'lead_2.wav', undefined],
    ]);
    expect(entry.tracks[0].notes).toEqual([{ pitch: 60, startBeat: 1, durationBeats: 1, velocity: 100 }]);
    expect(entry.tracks[1].mix).toEqual({ volume: 0.5, pan: 0 });
    expect(entry).not.toHaveProperty('bus');
    expect(fs.readFileSync(path.join(out, entry.tracks[0].midi as string)).subarray(0, 4).toString()).toBe('MThd');
    expect(warnings).toEqual([]);
  });

  it('a failed audio copy is a named warning, and the manifest takes the project tempo', async () => {
    const warnings: string[] = [];
    const entry = await writeBundleScene(
      tmp(),
      { folder: '01-X', name: 'X', bars: 1, tempoBpm: 90, timeSig: [4, 4], timeSignature: '4/4', key: null, tracks: [{ name: 'Gone', layer: 'loops', role: null, audioSrc: '/no/such.wav', midiClips: null, mix: null }] },
      warnings
    );
    expect(entry.tracks).toEqual([]);
    expect(warnings).toEqual([expect.stringMatching(/^Scene "X": failed to copy audio for "Gone": /)]);
    expect(makeManifest({ name: 'P', tempo: 0 }, [entry], '6.0.1')).toMatchObject({ schemaVersion: 1, project: 'P', tempoBpm: 90 });
    expect(makeManifest({ name: 'P', tempo: 128 }, [entry], '6.0.1').tempoBpm).toBe(128);
    expect(assignUniqueBases(['A', 'a', 'A'])).toEqual(['A', 'a_2', 'A_3']);
  });

  it('a full disk ends the export instead of leaving tracks out', async () => {
    const full = Object.assign(new Error('ENOSPC: no space left on device, copyfile'), { code: 'ENOSPC' });
    const copy = jest.spyOn(fs.promises, 'copyFile').mockRejectedValue(full);
    try {
      const track = { name: 'A', layer: 'loops' as const, role: null, audioSrc: '/a.wav', midiClips: null, mix: null };
      await expect(writeBundleScene(tmp(), { folder: '01-X', name: 'X', bars: 1, tempoBpm: 90, timeSig: [4, 4], timeSignature: '4/4', key: null, tracks: [track] }, [])).rejects.toBe(full);
    } finally {
      copy.mockRestore();
    }
  });
});

describe('a bundle takes its place whole', () => {
  const write = (dir: string, name: string): void => fs.writeFileSync(path.join(dir, name), name);

  it('the new one replaces the old one, and nothing else stays in the folder', async () => {
    const root = tmp();
    const out = path.join(root, 'Song (Ableton)');
    fs.mkdirSync(out);
    write(out, 'old.wav');
    await expect(publishBundle(out, async (dir) => (write(dir, 'new.wav'), 'done'))).resolves.toBe('done');
    expect([fs.readdirSync(root), fs.readdirSync(out)]).toEqual([['Song (Ableton)'], ['new.wav']]);
  });

  it('one that fails half way leaves the old one as it was', async () => {
    const root = tmp();
    const out = path.join(root, 'Song (Ableton)');
    fs.mkdirSync(out);
    write(out, 'old.wav');
    await expect(publishBundle(out, async (dir) => { write(dir, 'new.wav'); throw new Error('stopped'); })).rejects.toThrow('stopped');
    expect([fs.readdirSync(root), fs.readdirSync(out)]).toEqual([['Song (Ableton)'], ['old.wav']]);
  });
});
