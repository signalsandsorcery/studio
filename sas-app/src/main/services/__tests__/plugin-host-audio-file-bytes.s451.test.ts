/**
 * S-451: getAudioFileBytes reads back what renderVocalLine wrote.
 *
 * renderVocalLine writes `<dirname(project_path)>/vocal_renders/<file>.wav` with a project open (else
 * `<userData>/audio/vocal_renders/`), and the SDK documents getAudioFileBytes as reading "an audio file written by the
 * host". The read sandbox allowed `<userData>/audio` and the raw_audio / processed_audio / stems / samples /
 * audio-textures folders only, so with a project open the plugin got VALIDATION_ERROR for the host's own render.
 * The sandbox now admits `vocal_renders` too, checks the NORMALISED path (a `..` cannot walk out of an allowed
 * folder) and reads that same path. Real files in a scratch user-data dir; the user's real data is never touched.
 */
import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let mockUserData = '';
jest.mock('../../../shared/paths', () => ({
  ...jest.requireActual<Record<string, unknown>>('../../../shared/paths'),
  getConsistentUserDataPath: (): string => mockUserData,
}));

// audio-texture-service's import chain crashes at load in jest; the host only needs its resolveAudioPath re-export,
// which is the light audio-path-utils one.
jest.mock('../audio-texture-service', () => ({
  resolveAudioPath: jest.requireActual<{ resolveAudioPath: (p: string, d: string | null) => string }>(
    '../audio-path-utils',
  ).resolveAudioPath,
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(),
  onSharedEngineEvent: jest.fn().mockImplementation(() => () => undefined),
}));
jest.mock('../llm-service', () => ({
  LLMService: { getInstance: jest.fn().mockReturnValue({ isAvailable: () => true, generate: () => Promise.resolve('') }) },
}));
jest.mock('../../toast-helper', () => ({ showToast: jest.fn() }));
jest.mock('../metrics-logger', () => ({ logMetricsEvent: jest.fn() }));
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    isAvailableByName: jest.fn<(name: string) => Promise<boolean>>().mockResolvedValue(true),
    getAvailableInstruments: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    isInstrumentAvailable: jest.fn<() => Promise<boolean>>().mockResolvedValue(false),
    getInstrumentByPluginId: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    getInstrumentByName: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    refresh: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  },
}));
jest.mock('../plugin-preset-service', () => ({
  PluginPresetService: jest.fn().mockImplementation(() => ({
    getPresets: jest.fn().mockReturnValue([]),
    save: jest.fn(),
    delete: jest.fn(),
    getCategories: jest.fn().mockReturnValue([]),
  })),
}));

import { PluginHostImpl } from '../plugin-host-impl';
import { isPluginReadableAudioPath, PLUGIN_READABLE_AUDIO_FOLDERS } from '../plugin-host-mixins/audio-clip';
import { PluginError } from '../../../shared/types/plugin-sdk.types';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

let root = '';
/** The real layout: `.sasproj` files live in `<userData>/projects/`, so renders land in `<userData>/projects/vocal_renders`. */
let projectDir = '';
/** A project folder outside user data (an imported/moved project): the folder rule, not the userData rule, admits it. */
let otherProjectDir = '';
let outside = '';

function write(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function text(buf: ArrayBuffer): string {
  return Buffer.from(buf).toString('utf8');
}

async function refusal(host: PluginHostImpl, p: string): Promise<{ code: string; message: string }> {
  try {
    await host.getAudioFileBytes(p);
  } catch (err) {
    if (err instanceof PluginError) return { code: err.code, message: err.message };
    return { code: 'NON_PLUGIN_ERROR', message: String(err) };
  }
  return { code: 'READ', message: '' };
}

function makeHost(): PluginHostImpl {
  return new PluginHostImpl('s451-test', { projectId: 'proj-1' });
}

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's451-')));
  mockUserData = path.join(root, 'userData');
  projectDir = path.join(mockUserData, 'projects');
  otherProjectDir = path.join(root, 'Music', 'MySong');
  outside = path.join(root, 'outside');
  write(path.join(projectDir, 'legacy-1.sasproj'), '<EDIT/>');
  write(path.join(projectDir, 'project-data.json'), '{"secret":true}');
  write(path.join(otherProjectDir, 'project-data.json'), '{"secret":true}');
  write(path.join(outside, 'secret.txt'), 'secret');
});

afterAll(() => {
  // Literal scratch root from mkdtemp above; nothing else.
  if (root.includes(`${path.sep}s451-`)) fs.rmSync(root, { recursive: true, force: true });
});

describe('getAudioFileBytes reads the host\'s own vocal renders (S-451)', () => {
  it('with a project open: <project dir>/vocal_renders/x.wav is readable (the renderVocalLine location)', async () => {
    const f = write(path.join(projectDir, 'vocal_renders', 'line-1.wav'), 'RIFF-vocal');
    expect(text(await makeHost().getAudioFileBytes(f))).toBe('RIFF-vocal');
  });

  it('a project folder outside user data: its vocal_renders is readable too', async () => {
    const f = write(path.join(otherProjectDir, 'vocal_renders', 'line-2.wav'), 'RIFF-other');
    expect(text(await makeHost().getAudioFileBytes(f))).toBe('RIFF-other');
  });

  it('with no project: <userData>/audio/vocal_renders/x.wav stays readable', async () => {
    const f = write(path.join(mockUserData, 'audio', 'vocal_renders', 'line-3.wav'), 'RIFF-noproj');
    expect(text(await makeHost().getAudioFileBytes(f))).toBe('RIFF-noproj');
  });

  it('<project dir>/vocal_renders/../project-data.json is refused (the path is normalised first)', async () => {
    fs.mkdirSync(path.join(otherProjectDir, 'vocal_renders'), { recursive: true });
    const r = await refusal(makeHost(), `${otherProjectDir}/vocal_renders/../project-data.json`);
    expect(r.code).toBe('VALIDATION_ERROR');
    expect(r.message).toMatch(/Path not allowed/);
  });

  it('the same `..` walk out of an older folder is refused as well', async () => {
    fs.mkdirSync(path.join(otherProjectDir, 'stems'), { recursive: true });
    expect((await refusal(makeHost(), `${otherProjectDir}/stems/../project-data.json`)).code).toBe('VALIDATION_ERROR');
  });

  it('a `..` behind a symlinked folder inside vocal_renders never returns the outside file', async () => {
    const dir = path.join(otherProjectDir, 'vocal_renders');
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(path.join(outside), path.join(dir, 'link'));
    // The OS resolves link/.. to <root>, where outside/secret.txt's sibling lives; the lexical check sees
    // vocal_renders/secret.txt. Whatever happens, the secret's bytes must not come back.
    const r = await refusal(makeHost(), `${dir}/link/../outside/secret.txt`);
    expect(r.code).not.toBe('READ');
  });
});

describe('the existing sandbox is unchanged', () => {
  it.each(['raw_audio', 'processed_audio', 'stems', 'samples', 'audio-textures'])(
    '%s inside a project folder is readable',
    async (folder: string) => {
      const f = write(path.join(otherProjectDir, folder, 'a.wav'), `RIFF-${folder}`);
      expect(text(await makeHost().getAudioFileBytes(f))).toBe(`RIFF-${folder}`);
    },
  );

  it('anything under <userData>/audio is readable', async () => {
    const f = write(path.join(mockUserData, 'audio', 'misc', 'b.wav'), 'RIFF-misc');
    expect(text(await makeHost().getAudioFileBytes(f))).toBe('RIFF-misc');
  });

  it.each([
    ['a project file beside the folders', (): string => path.join(otherProjectDir, 'project-data.json')],
    ['a .sasproj in user data, outside audio', (): string => path.join(projectDir, 'legacy-1.sasproj')],
    ['a file outside every root', (): string => path.join(outside, 'secret.txt')],
  ])('%s is refused', async (_label: string, p: () => string) => {
    const r = await refusal(makeHost(), p());
    expect(r.code).toBe('VALIDATION_ERROR');
  });

  it('a folder that only resembles vocal_renders is refused', async () => {
    for (const folder of ['vocal_renders_old', 'my_vocal_renders', 'vocal-renders']) {
      const f = write(path.join(otherProjectDir, folder, 'c.wav'), 'RIFF-c');
      expect((await refusal(makeHost(), f)).code).toBe('VALIDATION_ERROR');
    }
  });

  it('a missing file is FILE_NOT_FOUND; an empty path is VALIDATION_ERROR', async () => {
    expect((await refusal(makeHost(), path.join(otherProjectDir, 'vocal_renders', 'nope.wav'))).code).toBe('FILE_NOT_FOUND');
    expect((await refusal(makeHost(), '')).code).toBe('VALIDATION_ERROR');
  });
});

describe('isPluginReadableAudioPath', () => {
  const ud = '/Users/fixture-user/Library/Application Support/signals-and-sorcery/audio';
  it.each([
    ['/Users/fixture-user/Library/Application Support/signals-and-sorcery/projects/vocal_renders/x.wav', true],
    ['/Users/fixture-user/Music/Song/vocal_renders/x.wav', true],
    ['/Users/fixture-user/Music/Song/VOCAL_RENDERS/x.wav', true],
    ['/Users/fixture-user/Music/Song/stems/x.wav', true],
    [`${ud}/anything.wav`, true],
    ['/Users/fixture-user/Music/Song/vocal_renders/../project-data.json', false],
    ['/Users/fixture-user/Music/Song/vocal_renders', false],
    ['/Users/fixture-user/Music/Song/project-data.json', false],
    ['/etc/passwd', false],
  ])('%s → %s', (p: string, ok: boolean) => {
    expect(isPluginReadableAudioPath(p, ud)).toBe(ok);
  });

  it('the folder list is exactly the five older folders plus vocal_renders', () => {
    expect(PLUGIN_READABLE_AUDIO_FOLDERS.source).toBe(
      '[\\\\/](raw_audio|processed_audio|stems|samples|audio-textures|vocal_renders)[\\\\/]',
    );
  });
});
