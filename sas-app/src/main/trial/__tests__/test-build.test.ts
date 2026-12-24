/**
 * @jest-environment node
 *
 * A test build runs beside the normal Studio and never meets its data. Here the app's own code runs as such a build.
 */
import * as fs from 'fs';
import * as path from 'path';

let home = '';
const handlers = new Map<string, () => Promise<unknown>>();
jest.mock('../../../shared/app-identity', () => jest.requireActual('../identity'));
jest.mock('os', () => ({ ...(jest.requireActual('os') as object), homedir: () => home }));
jest.mock('electron', () => ({
  app: { isPackaged: true, getPath: (name: string) => (name === 'home' ? home : path.join(home, name)), getAppPath: () => home, getVersion: () => '0' },
  ipcMain: { handle: (name: string, handler: () => Promise<unknown>) => { handlers.set(name, handler); } },
}));
// As scripts/build-main.js puts it: the rest of that file is the panel.
jest.mock('../../trial-panels', () => ({ projectRefusal: (jest.requireActual('../apart') as typeof import('../apart')).normalProjectRefusal }));
// Never the real ones: they ask for the administrator's password and change this computer.
const installer = { install: jest.fn(), installUserLocal: jest.fn(), uninstall: jest.fn(), uninstallUserLocal: jest.fn(), getStatus: jest.fn() };
jest.mock('../../services/cli-installer', () => installer);
jest.mock('../../services/cli-installer-windows', () => ({ windowsChange: jest.fn(), windowsStatus: jest.fn() }));
jest.mock('electron-store', () => ({ __esModule: true, default: class { get(): undefined { return undefined; } set(): void { /* kept nowhere */ } } }));

import { normalFolderIn, normalProjectRefusal, startApart, type TestApp } from '../apart';
import { IDENTITY, NORMAL } from '../identity';

const { IDENTITY: PUBLISHED } = jest.requireActual('../../../shared/app-identity') as { IDENTITY: typeof IDENTITY };
const { tmpdir } = jest.requireActual('os') as typeof import('os');
const support = (name: string): string => path.join(home, 'Library/Application Support', name);

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'test-build-')));
  fs.mkdirSync(support('signals-and-sorcery'), { recursive: true });
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

it('has another name for everything the normal Studio has a name for, and no port of it', () => {
  // People's projects, settings and sign-in are found by these: they never change.
  expect(PUBLISHED).toEqual({
    folder: 'signals-and-sorcery', displayName: 'Signals & Sorcery Studio', projects: 'Signals and Sorcery', exports: 'Signals & Sorcery Exports',
    logs: 'Signals & Sorcery', ports: { engine: 9998, api: 7655, mcp: 19100 }, test: false,
  });
  expect(NORMAL).toEqual({ folder: PUBLISHED.folder, projects: PUBLISHED.projects });
  expect(IDENTITY.test).toBe(true);
  for (const name of ['folder', 'displayName', 'projects', 'exports', 'logs'] as const) expect([name, IDENTITY[name]]).not.toEqual([name, PUBLISHED[name]]);
  expect(IDENTITY.displayName).toMatch(/^TEST BUILD/); // first, where a narrow window still shows it
  // The engine tries 13 ports in a row and the API 6.
  const taken = ({ ports }: typeof IDENTITY): number[] => [...Array.from({ length: 13 }, (_, i) => ports.engine + i), ...Array.from({ length: 6 }, (_, i) => ports.api + i), ports.mcp];
  const all = [...taken(IDENTITY), ...taken(PUBLISHED)];
  expect(new Set(all).size).toBe(all.length);
});

describe('at its start', () => {
  const start = (own: string, asked?: string, platform: NodeJS.Platform = 'darwin') => {
    const done: string[][] = [];
    const app: TestApp = {
      setName: (name) => done.push(['name', name]), setPath: (name, folder) => done.push([name, folder]),
      say: (_title, words) => done.push(['said', words]), exit: (code) => done.push(['exit', String(code)]),
    };
    return { started: startApart(app, { platform, homes: [home], own, ...(asked === undefined ? {} : { asked }) }), done };
  };

  it('takes a name and a folder of its own before anything is opened', () => {
    const own = support('signals-and-sorcery-test');
    expect(start(own)).toEqual({ started: true, done: [['name', 'signals-and-sorcery-test'], ['userData', own], ['sessionData', own]] });
    expect(fs.existsSync(own)).toBe(true);
    const other = path.join(home, 'elsewhere');
    expect(start(own, other).done.slice(1)).toEqual([['userData', other], ['sessionData', other]]);
  });

  it('does not start with the normal folder, in a sentence, whatever way it is named', () => {
    const [own, normal] = [support('signals-and-sorcery-test'), support('signals-and-sorcery')];
    const link = path.join(home, 'link');
    fs.symlinkSync(normal, link);
    for (const asked of [normal, `${normal}/`, path.join(normal, 'new/folder'), path.dirname(normal), link, path.join(link, 'x'), path.join(normal, '..', 'Signals-And-Sorcery')]) {
      const { started, done } = start(own, asked);
      expect([asked, started, done.map(([what]) => what)]).toEqual([asked, false, ['said', 'exit']]);
      expect(done[0][1]).toContain('did not start. Nothing was changed.');
      expect(done[0][1]).toContain(normal);
    }
    expect(start(normal, own).started).toBe(false); // its own folder is a wrong one, though Electron was given a good one
    expect(fs.readdirSync(normal)).toEqual([]);
    expect(normalFolderIn(own, [home])).toBeNull(); // the same beginning is not the same folder
  });

  it('does not start where the engine cannot be kept apart', () => {
    for (const platform of ['win32', 'linux'] as const) expect(start(support('signals-and-sorcery-test'), undefined, platform).done.map(([what]) => what)).toEqual(['said', 'exit']);
  });
});

it('the app finds its data, its doors, its projects and its exports in folders of the test build', async () => {
  const paths = await import('../../../shared/paths');
  const own = support('signals-and-sorcery-test');
  expect([paths.getConsistentUserDataPath(), paths.getSamplePacksDir(), paths.presetMapDir()].filter((one) => !one.startsWith(own + path.sep) && one !== own)).toEqual([]);
  expect([paths.runtimeDirUnder(home, 'darwin'), paths.agentRecordsDirUnder(home, 'darwin')]).toEqual([path.join(home, '.signals-and-sorcery-test'), path.join(home, '.signals-and-sorcery-test')]);
  const { AudioToolInstallerService } = await import('../../services/audio-tool-installer');
  const { StemSplitterInstallerService } = await import('../../services/stem-splitter-installer');
  if (process.platform === 'darwin') expect([AudioToolInstallerService.getInstallPath(), StemSplitterInstallerService.getInstallPath()]).toEqual([path.join(own, 'bin/audio-tool'), path.join(own, 'bin/stem-splitter')]);
  const { defaultCoreProjectsFolder } = await import('../../services/core-project-session');
  expect(defaultCoreProjectsFolder()).toBe(path.join(home, 'Music/Signals and Sorcery Test/New engine'));
  const { defaultExportFolder } = await import('../../services/arranger/arrangement-export-folder');
  expect(path.basename(defaultExportFolder())).toBe('Signals & Sorcery Test Exports');
  const { diagLogRoot } = await import('../../services/diagnostics/diag-common');
  expect(diagLogRoot(home, 'darwin', own)).toBe(path.join(home, 'Library/Logs/Signals & Sorcery Test'));
});

it('its engine has a home, a port and logs of its own', async () => {
  Object.defineProperty(process, 'resourcesPath', { value: path.join(home, 'resources'), configurable: true });
  const { AudioEngineManager } = await import('../../services/audio-engine-manager');
  const { CORE_PROFILE } = await import('../../services/engine-profile');
  const { getAudioEnginePort } = await import('../../../audio-engine/port-registry');
  const manager = new AudioEngineManager(undefined, null) as unknown as {
    port: number; buildLaunch(profile: unknown, port: number, log: boolean): Promise<{ args: string[]; env: NodeJS.ProcessEnv; crashLogDir: string }>;
  };
  expect([manager.port, getAudioEnginePort()]).toEqual([12410, 12410]);
  const { env, crashLogDir } = await manager.buildLaunch(CORE_PROFILE, manager.port, false);
  const engineHome = path.join(support('signals-and-sorcery-test'), 'engine-home');
  expect(env.HOME).toBe(engineHome);
  expect([crashLogDir, env.SAS_CORE_RENDER_CACHE_DIR].filter((one) => !one?.startsWith(engineHome + path.sep))).toEqual([]);
  expect(fs.existsSync(path.join(engineHome, 'Library/Application Support/signals-and-sorcery'))).toBe(true); // recordings are refused without it
  expect(fs.readdirSync(support('signals-and-sorcery'))).toEqual([]);
});

it('the projects of the normal Studio are neither opened nor replaced', async () => {
  const { preflightCreateTarget, preflightOpenTarget } = await import('../../services/core-project-session');
  const song = path.join(home, 'Music/Signals and Sorcery/New engine/Song.sasproject');
  fs.mkdirSync(song, { recursive: true });
  expect(preflightOpenTarget(song, home)).toMatchObject({ ok: false, error: expect.stringContaining('leaves the projects of your normal Studio alone') });
  expect(preflightCreateTarget(path.join(path.dirname(song), 'New.sasproject'), home)).toMatchObject({ ok: false, error: expect.stringContaining('copy it to another folder') });
  expect(normalProjectRefusal(path.join(home, 'Music/Signals and Sorcery Test/New engine/Song.sasproject'), home)).toBeNull();
  expect(fs.readFileSync(path.resolve(__dirname, '../loops.ts'), 'utf8')).toContain("export { normalProjectRefusal as projectRefusal } from './apart';");
  const session = fs.readFileSync(path.resolve(__dirname, '../../services/core-project-session.ts'), 'utf8');
  expect(session.match(/projectRefusal\((packagePath|targetPath), /g)).toHaveLength(3); // open, new and Save As
});

it('the sas command of the normal Studio stays, and a test build is not counted', async () => {
  const { registerCliInstallIpc } = await import('../../ipc-cli-install');
  registerCliInstallIpc();
  for (const what of ['install', 'installUserLocal', 'uninstall', 'uninstallUserLocal']) expect(await handlers.get(`cli:${what}`)!()).toMatchObject({ ok: false, error: expect.stringContaining('test build') });
  for (const real of Object.values(installer)) expect(real).not.toHaveBeenCalled();
  const sent = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
  const analytics = await import('../../services/analytics');
  analytics.trackSessionStart();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(sent).not.toHaveBeenCalled();
  sent.mockRestore();
});
