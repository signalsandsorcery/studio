/**
 * @jest-environment node
 *
 * An export has its name only when it is whole. The real export_audio, export_track_audio and MIDI bundle write into a
 * scratch folder while the disk fills, the folder goes away, or another file takes the name.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn(), removeHandler: jest.fn() },
  app: { getPath: jest.fn().mockReturnValue('/mock/path'), getVersion: (): string => '0.0.0-test', getName: (): string => 'sas-test' },
  BrowserWindow: { getAllWindows: jest.fn(() => []) },
}));
type Work = (report: (percent: number, label: string) => void) => Promise<{ ok: boolean; error?: string }>;
// The job runs here and now, its outcome is the tool's answer.
jest.mock('../../services/async-job-helper', () => ({
  startAsyncJob: (_job: unknown, work: Work) => work(() => undefined),
}));

import { CORE_EXPORT_TOOL_HANDLERS } from '../core/core-export-handlers';
import { runCoreRouted } from '../../services/core-routed-call';
import { _setCoreExportDepsForTests, writeMidiBundleZip } from '../../services/core-scene-export';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { findCoreScene } from '../../services/core-document';
import { installFakeCore, uninstallFakeCore } from '../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../services/__tests__/fixtures/core-s3-transcripts';
import { heldByAnotherProgram } from '../../services/__tests__/fixtures/held-file';

const promises = jest.requireActual<typeof import('fs/promises')>('fs/promises');
let dir: string;
let out: string;
let whileRendering: () => void;

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  installFakeCore();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whole-'));
  fs.mkdirSync(path.join(dir, 'out'));
  out = path.join(dir, 'out', 'song.wav');
  const rendered = path.join(dir, 'render.wav');
  fs.writeFileSync(rendered, 'the whole render');
  whileRendering = () => undefined;
  _setCoreExportDepsForTests({
    engine: async () => ({
      sceneRenderOnly: async () => {
        whileRendering();
        return { ok: true, data: { success: true, outputPath: rendered, durationSeconds: 8, fileSizeBytes: 16 } };
      },
    }),
    sampleRate: async () => 48_000,
    withRenderLock: async (_kind, fn) => fn(),
  });
});

afterEach(() => {
  _setCoreExportDepsForTests(null);
  uninstallFakeCore();
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const folder = (): string[] => fs.readdirSync(path.dirname(out));
const answer = async (r: unknown): Promise<{ ok?: boolean; success?: boolean; error?: string }> => (await r) as { ok?: boolean; error?: string };

describe.each(['export_audio', 'export_track_audio'])('%s', (tool) => {
  const run = (overwrite = false) => {
    const scene = findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene;
    const params = tool === 'export_audio' ? { scene: scene.name, output: out, overwrite } : { track: scene.tracks[0].id, output: out, overwrite };
    return answer(runCoreRouted(tool, () => CORE_EXPORT_TOOL_HANDLERS[tool](params)));
  };

  it('writes the whole file, and nothing else', async () => {
    expect(await run()).toMatchObject({ ok: true });
    expect(folder()).toEqual(['song.wav']);
    expect(fs.readFileSync(out, 'utf8')).toBe('the whole render');
  });

  it('a disk that fills half way leaves the earlier export as it was, and no half file', async () => {
    fs.writeFileSync(out, 'the earlier export');
    jest.spyOn(promises, 'copyFile').mockImplementationOnce(async (_from, to) => {
      fs.writeFileSync(to, 'the who');
      throw new Error('ENOSPC: no space left on device');
    });
    expect(await run(true)).toMatchObject({ ok: false, error: expect.stringMatching(/^Not enough free disk space to write this file\. Free up space/) });
    expect(folder()).toEqual(['song.wav']);
    expect(fs.readFileSync(out, 'utf8')).toBe('the earlier export');
  });

  it('a target folder that goes away meanwhile is an error, not a file elsewhere', async () => {
    whileRendering = () => fs.rmSync(path.dirname(out), { recursive: true });
    expect(await run()).toMatchObject({ ok: false, error: expect.stringMatching(/^The folder for this file is not there any more/) });
    expect(fs.existsSync(path.dirname(out))).toBe(false);
  });

  it('a file that takes the name meanwhile is kept, unless the export may replace it', async () => {
    whileRendering = () => fs.writeFileSync(out, 'somebody else');
    expect(await run()).toMatchObject({ ok: false, error: expect.stringContaining('took the name') });
    expect(fs.readFileSync(out, 'utf8')).toBe('somebody else');
    expect(await run(true)).toMatchObject({ ok: true });
    expect(fs.readFileSync(out, 'utf8')).toBe('the whole render');
    expect(folder()).toEqual(['song.wav']);
  });
});

// Another program (a virus scanner, a player) has the earlier export open for a second, with no sharing: Windows refuses
// the rename until it lets go. Nothing like it exists elsewhere.
(process.platform === 'win32' ? it : it.skip)('waits for a program that holds the earlier export for a second', async () => {
  fs.writeFileSync(out, 'the earlier export');
  const script = "$f=[IO.File]::Open($env:HELD,'Open','Read','None'); [Console]::Out.WriteLine('held'); Start-Sleep -Milliseconds 1000; $f.Close()";
  const holder = spawn('powershell.exe', ['-NoProfile', '-Command', script], { env: { ...process.env, HELD: out }, stdio: ['ignore', 'pipe', 'inherit'] });
  const ended = new Promise((resolve) => holder.once('exit', resolve));
  await new Promise((resolve) => holder.stdout.once('data', resolve));
  const scene = findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene;
  expect(await answer(CORE_EXPORT_TOOL_HANDLERS.export_audio({ scene: scene.name, output: out, overwrite: true }))).toMatchObject({ ok: true });
  expect(fs.readFileSync(out, 'utf8')).toBe('the whole render');
  await ended;
}, 20_000);

// It stays open there: the musician reads which file and what to do, and the earlier file is as it was.
(process.platform === 'win32' ? it : it.skip)('names an earlier export that stays open in another program, and leaves it', async () => {
  const words = (name: string): string => `${name} is open in another program, so it was not replaced: the earlier file is still there. Close it in that program and export again, or choose another name.`;
  fs.writeFileSync(out, 'the earlier export');
  const scene = findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene;
  let held = await heldByAnotherProgram(out);
  try {
    expect(await answer(CORE_EXPORT_TOOL_HANDLERS.export_audio({ scene: scene.name, output: out, overwrite: true }))).toMatchObject({ ok: false, error: words('song.wav') });
    const track = { track: scene.tracks[0].id, output: out, overwrite: true };
    expect(await answer(runCoreRouted('export_track_audio', () => CORE_EXPORT_TOOL_HANDLERS.export_track_audio(track)))).toMatchObject({ ok: false, error: words('song.wav') });
  } finally {
    await held.letGo();
  }
  expect(folder()).toEqual(['song.wav']);
  expect(fs.readFileSync(out, 'utf8')).toBe('the earlier export');
  const zip = path.join(dir, 'out', 'song.zip');
  fs.writeFileSync(zip, 'the earlier bundle');
  held = await heldByAnotherProgram(zip);
  const tracks = [{ trackName: 'Bass', clips: [{ startTime: 0, endTime: 8, notes: [{ pitch: 40, startBeat: 0, durationBeats: 1, velocity: 100, channel: 0 }] }] }];
  try {
    await expect(writeMidiBundleZip(zip, tracks, 120, '4/4')).rejects.toThrow(words('song.zip'));
  } finally {
    await held.letGo();
  }
  expect(fs.readFileSync(zip, 'utf8')).toBe('the earlier bundle');
}, 60_000);

it('takes away what a killed export left a day ago, and nothing else', async () => {
  const beside = path.dirname(out);
  const make = (name: string, file: string | null, hours: number): void => {
    const at = new Date(Date.now() - hours * 3_600_000);
    fs.mkdirSync(path.join(beside, name));
    if (file) {
      fs.writeFileSync(path.join(beside, name, file), 'half');
      fs.utimesSync(path.join(beside, name, file), at, at);
    }
    fs.utimesSync(path.join(beside, name), at, at);
  };
  make('.scene-export-old', 'export.wav', 30);
  make('.scene-export-older', 'render.wav', 300);
  make('.scene-export-empty', null, 30);
  make('.scene-export-running', 'export.wav', 1);
  make('.scene-export-mine', 'my notes.txt', 300);
  make('old takes', 'export.wav', 300);
  const scene = findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene;
  expect(await answer(CORE_EXPORT_TOOL_HANDLERS.export_audio({ scene: scene.name, output: out }))).toMatchObject({ ok: true });
  expect(folder().sort()).toEqual(['.scene-export-mine', '.scene-export-running', 'old takes', 'song.wav']);
  expect(fs.readdirSync(path.join(beside, '.scene-export-mine'))).toEqual(['my notes.txt']);
});

it('export_audio: a level that cannot be applied leaves the export without it, and says so', async () => {
  findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene.levelDb = -3;
  const levels = await import('../../services/scene-level-service');
  jest.spyOn(levels, 'applySceneLevelToFile').mockRejectedValueOnce(new Error('no level'));
  const scene = findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene;
  const r = await answer(CORE_EXPORT_TOOL_HANDLERS.export_audio({ scene: scene.name, output: out }));
  expect(r).toMatchObject({ ok: false, error: expect.stringContaining('level (-3 dB) could not be applied') });
  expect(fs.readFileSync(out, 'utf8')).toBe('the whole render');
  expect(folder()).toEqual(['song.wav']);
});

it('a MIDI bundle replaces the earlier one only when it is whole', async () => {
  const zip = path.join(dir, 'out', 'song.zip');
  fs.writeFileSync(zip, 'the earlier bundle');
  const tracks = [{ trackName: 'Bass', clips: [{ startTime: 0, endTime: 8, notes: [{ pitch: 40, startBeat: 0, durationBeats: 1, velocity: 100, channel: 0 }] }] }];
  const real = fs.createWriteStream;
  const spy = jest.spyOn(jest.requireActual<typeof import('fs')>('fs'), 'createWriteStream').mockImplementationOnce((to) => {
    const stream = real(to);
    stream.once('ready', () => stream.destroy(new Error('ENOSPC')));
    return stream;
  });
  await expect(writeMidiBundleZip(zip, tracks, 120, '4/4')).rejects.toThrow('ENOSPC');
  expect(spy).toHaveBeenCalled();
  expect(fs.readFileSync(zip, 'utf8')).toBe('the earlier bundle');
  expect(await writeMidiBundleZip(zip, tracks, 120, '4/4')).toBeGreaterThan(100);
  expect(fs.readFileSync(zip).subarray(0, 2).toString()).toBe('PK');
  expect(folder()).toEqual(['song.zip']);
});
