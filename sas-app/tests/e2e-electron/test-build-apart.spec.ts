/**
 * A test build of Studio (STUDIO_TRY), started as a person starts it: with nothing named, in a home where the normal Studio has
 * its data. It works in folders of its own, and leaves every file of the other one as it is. Any other app skips this.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { _electron as electron, expect, test, type Page } from '@playwright/test';
import { apiReady, project } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { compose, PARTS, tool } from './tones';

const APP = join(__dirname, '../..');
const isTestBuild = existsSync(join(APP, 'dist/main/trial/start.js'));
const DATA = 'Library/Application Support';
const scenes = async (page: Page): Promise<string[]> => ((await tool(page, 'scene_get_all', {})).scenes as { name: string }[]).map(({ name }) => name);

/** Every file and folder below `folder`: what it holds and when it was last changed. */
function everything(folder: string, below = folder): string[] {
  return readdirSync(folder).sort().flatMap((name) => {
    const file = join(folder, name);
    const { mtimeMs, ctimeMs, size, mode } = lstatSync(file);
    const isFolder = lstatSync(file).isDirectory();
    const line = `${relative(below, file)} ${mode} ${mtimeMs} ${ctimeMs} ${isFolder ? 'folder' : `${size} ${createHash('sha256').update(readFileSync(file)).digest('hex')}`}`;
    return isFolder ? [line, ...everything(file, below)] : [line];
  });
}

test.describe('A test build beside the normal Studio, in a disposable home', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.skip(!isTestBuild, 'This app is not a test build.');
  test.setTimeout(170_000);

  // eslint-disable-next-line no-empty-pattern -- no fixture: the app is started by the test itself
  test('it makes and keeps a song in its own folders, and the normal one\'s files stay as they are', async ({}, info) => {
    const home = join(process.env.HOME!, '../beside');
    const put = (file: string, text: string): void => { mkdirSync(dirname(join(home, file)), { recursive: true }); writeFileSync(join(home, file), text); };
    // Nothing in these is what the app expects: one that opened them would fail, or mend them.
    const theirs = [`${DATA}/signals-and-sorcery`, `${DATA}/sas-core`, '.signals-and-sorcery', 'Music/Signals and Sorcery', 'Music/Signals & Sorcery Exports', 'Library/Logs/Signals & Sorcery', '.local/bin'];
    put(`${DATA}/signals-and-sorcery/config.json`, '{"theirs":true}');
    put(`${DATA}/signals-and-sorcery/signals-and-sorcery.db`, 'the normal one\'s');
    put(`${DATA}/signals-and-sorcery/recordings/take.wav`, 'a take');
    put(`${DATA}/sas-core/render-cache-core/one.wav`, 'a render');
    put('.signals-and-sorcery/mcp.json', '{"port":1}');
    put('.signals-and-sorcery/plugins/theirs/package.json', '{');
    put('Music/Signals and Sorcery/A song/project.sas', 'a song');
    put('Music/Signals & Sorcery Exports/a song.wav', 'an export');
    put('Library/Logs/Signals & Sorcery/main.log', 'a log');
    put('.local/bin/sas', 'the normal command');
    mkdirSync(join(home, 'tmp'), { recursive: true });
    const now = (): Record<string, string[]> => Object.fromEntries(theirs.map((folder) => [folder, [`${lstatSync(join(home, folder)).mtimeMs}`, ...everything(join(home, folder))]]));
    const before = now();

    const { PATH, LANG } = process.env as Record<string, string>;
    const start = () => electron.launch({
      args: [APP], cwd: home,
      // No folder and no port is named: these are the test build's own. No sound and no question leaves the computer.
      env: {
        PATH: PATH!, LANG: LANG ?? 'en_US.UTF-8', HOME: home, CFFIXED_USER_HOME: home, TMPDIR: join(home, 'tmp'), NODE_ENV: 'production',
        SAS_ENGINE_DUMMY_DEVICE: '1', SAS_REQUIRE_ISOLATED_HOME: '1', SAS_TRIAL_NO_CORE_PLUGIN_SCAN: '1', SAS_TRIAL_OFFLINE: '1',
      },
    });
    let song: string[] = [];
    let path = '';
    let app = await start();
    try {
      const page = await app.firstWindow();
      await apiReady(page);
      expect(await app.evaluate(({ app }) => [app.getName(), app.getPath('userData')])).toEqual(['signals-and-sorcery-test', join(home, DATA, 'signals-and-sorcery-test')]);
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getTitle()), 'the window says so').toContain('TEST BUILD');
      expect(((await fetch('http://127.0.0.1:12440/health').then((r) => r.json())) as { server: string }).server).toBe('native-mcp');
      await compose(page, (name) => info.outputPath(name), [PARTS[0]]);
      await tool(page, 'scene_create', { name: 'Made by the test build' });
      song = await scenes(page);
      expect(song).toContain('Made by the test build');
      ({ path } = await project(page) as unknown as { path: string });
      expect(relative(home, path)).toMatch(/^Music\/Signals and Sorcery Test\//);
    } finally { await app.close(); }

    app = await start();
    try {
      const page = await app.firstWindow();
      await apiReady(page);
      await tool(page, 'project_open', { path });
      await expect.poll(() => scenes(page), 'the song is there again').toEqual(song);
    } finally { await app.close(); }

    expect(now()).toEqual(before);
    // What is new in the home is the test build's, or a folder every Mac app gets by its own name.
    const own = (folder: string): string[] => readdirSync(join(home, folder)).sort();
    expect(own('.').filter((name) => !['.local', '.signals-and-sorcery', 'Library', 'Music', 'tmp', '.CFUserTextEncoding', 'Documents'].includes(name))).toEqual(['.signals-and-sorcery-test']);
    // Electron makes this folder where there is none.
    if (existsSync(join(home, 'Documents'))) expect(own('Documents')).toEqual([]);
    expect(own('Music')).toEqual(expect.arrayContaining(['Signals & Sorcery Exports', 'Signals and Sorcery']));
    expect(own('Music').filter((name) => !/^Signals (and|&) Sorcery( Test)?( Exports)?$/.test(name))).toEqual([]);
    expect(own(DATA).filter((name) => name !== 'CrashReporter'), 'macOS keeps one of its own there').toEqual(['sas-core', 'signals-and-sorcery', 'signals-and-sorcery-test']);
  });
});
