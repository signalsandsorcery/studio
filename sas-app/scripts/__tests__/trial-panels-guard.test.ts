/** A panel that is only for trying is in no published app, on Web or Desktop: not by an import, not by a wrong setting, and the finished files are searched for it. */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { PANEL_ID } from '../../src/shared/audio/loops-from-words/name';
import { TRIAL_BUILTINS } from '../../src/main/trial-panels';
import { TRIAL_PANELS } from '../../src/renderer/trial-panels';

type Host = 'web' | 'desktop';
interface Built { type: 'chunk' | 'asset'; fileName: string; code?: string; source?: string | Uint8Array; modules?: Record<string, object> }
interface Plugin { resolveId(source: string): string | null; generateBundle(this: { error(words: string): never }, options: object, bundle: Record<string, Built>): void }
const { TRIALS, trialOf, trialPanelsPlugin, trialFilesIn, assertNoTrial } = require('../trial-panels') as {
  TRIALS: Record<string, { web: string; desktop: string; main: string; folders: string[]; marks: string[] }>;
  trialOf(host: Host, env: Record<string, string>): object | null;
  trialPanelsPlugin(host: Host, env: Record<string, string>): Plugin;
  trialFilesIn(folder: string): string[];
  assertNoTrial(folder: string): void;
};
const { clearTrial } = require('../build-main') as { clearTrial(dist: string): void };
const SRC = path.resolve(__dirname, '../../src');
const TRYING = { STUDIO_TRY: 'loops-from-words', STUDIO_BASE: '/studio/try/' };

const build = (env: Record<string, string>, ...files: Built[]): void =>
  trialPanelsPlugin('web', env).generateBundle.call({ error: (words) => { throw Error(words); } }, {}, Object.fromEntries(files.map((file) => [file.fileName, file])));
const page: Built = { type: 'chunk', fileName: 'assets/main.js', code: 'const a="@signalsandsorcery/loops"', modules: { '/x/sas-app/src/renderer/trial-panels.ts': {} } };

function* sources(folder: string): Generator<string> {
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    const file = path.join(folder, entry.name);
    if (entry.isDirectory()) { if (entry.name !== 'node_modules') yield* sources(file); }
    else if (/\.(ts|tsx|js|mts)$/.test(entry.name)) yield file;
  }
}

it('nothing in the app imports a panel that is only for trying', () => {
  expect([TRIAL_PANELS, TRIAL_BUILTINS]).toEqual([[], []]);
  const own = (file: string): boolean => /[\\/](loops-from-words|trial)[\\/]/.test(file);
  const importing = [...sources(SRC)].filter((file) => !own(file) && /(from|import|require)\s*\(?\s*['"][^'"]*(loops-from-words|\/trial\/)/.test(fs.readFileSync(file, 'utf8')));
  expect(importing).toEqual([]);
});

it('a published page is refused when its finished files contain any of the panel', () => {
  expect(() => build({}, page)).not.toThrow();
  const refused = /only for trying is in the published app: assets\/x/;
  expect(() => build({}, page, { type: 'chunk', fileName: 'assets/x.js', code: `x("${PANEL_ID}")`, modules: {} })).toThrow(refused);
  expect(() => build({}, page, { type: 'chunk', fileName: 'assets/x.js', code: '', modules: { '/a/src/shared/audio/loops-from-words/cut.ts': {} } })).toThrow(refused);
  // The worker's code comes as a file without a list of modules.
  expect(() => build({}, page, { type: 'asset', fileName: 'assets/x-worker.js', source: Buffer.from('"word-loops-panel"') })).toThrow(refused);
});

it('the marks that are searched for are in the panel\'s own files', () => {
  for (const { web, desktop, main, marks } of Object.values(TRIALS)) {
    expect([web, desktop, path.join(SRC, 'main', `${main}.ts`)].filter((file) => !fs.existsSync(file))).toEqual([]);
    const own = ['renderer/components/loops-from-words', 'shared/audio/loops-from-words', 'main/trial'].flatMap((folder) => [...sources(path.join(SRC, folder))])
      .map((name) => fs.readFileSync(name, 'utf8')).join('\n');
    expect(marks.filter((mark) => !own.includes(mark))).toEqual([]);
  }
  expect(TRIALS['loops-from-words'].marks).toContain(PANEL_ID);
});

it('a page for trying has another address, holds the panel, and is asked for by name', () => {
  expect([trialOf('web', {}), trialOf('desktop', {})]).toEqual([null, null]);
  for (const base of ['', '/studio', '/studio/', 'studio/']) expect(() => trialOf('web', { ...TRYING, STUDIO_BASE: base })).toThrow('cannot have the address of the published one');
  expect(() => trialOf('desktop', { STUDIO_TRY: 'constructor' })).toThrow('names no panel');
  expect(trialPanelsPlugin('web', {}).resolveId('../trial-panels')).toBeNull();
  expect(trialPanelsPlugin('web', TRYING).resolveId('../trial-panels')).toBe(TRIALS['loops-from-words'].web);
  expect(trialPanelsPlugin('desktop', { STUDIO_TRY: 'loops-from-words' }).resolveId('../trial-panels')).toBe(TRIALS['loops-from-words'].desktop);
  expect(trialPanelsPlugin('web', TRYING).resolveId('../panels')).toBeNull();
  expect(() => build(TRYING, page)).toThrow('does not contain it');
});

it('the page\'s build uses it, and keeps a page for trying out of the published folder', () => {
  const config = fs.readFileSync(path.join(SRC, '../vite.browser.config.mts'), 'utf8');
  expect(config).toContain('plugins: [trialPanelsPlugin(\'web\')');
  expect(config).toContain("trialOf('web') ? 'dist/browser-try' : 'dist/browser'");
});

describe('the finished Desktop app', () => {
  let dist = '';
  const put = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(dist, file)), { recursive: true });
    fs.writeFileSync(path.join(dist, file), text);
  };
  beforeEach(() => { dist = fs.mkdtempSync(path.join(os.tmpdir(), 'trial-guard-')); });
  afterEach(() => fs.rmSync(dist, { recursive: true, force: true }));

  it('is refused when any file of it has the panel, and the next build takes away what an earlier one left', () => {
    put('main/index.js', 'start()');
    put('browser-try/assets/main.js', PANEL_ID);
    expect(() => assertNoTrial(dist)).not.toThrow();
    put('shared/audio/loops-from-words/cut.js', '');
    put('main/trial/loops.js', '');
    put('main/other.js', `const id = "${PANEL_ID}"`);
    expect(trialFilesIn(dist).sort()).toEqual(['main/other.js', 'main/trial/loops.js', 'shared/audio/loops-from-words/cut.js']);
    expect(() => assertNoTrial(dist)).toThrow('only for trying is in this app');
    clearTrial(dist);
    expect(() => assertNoTrial(dist)).not.toThrow();
    // The window's files are Vite's: they are built anew, and a build with the panel in them is refused.
    put('renderer/assets/main.js', 'x("word-loops-panel")');
    clearTrial(dist);
    expect(() => assertNoTrial(dist)).toThrow('renderer/assets/main.js');
  });

  it('is searched by the build and before packaging, and its settings leave the panel out', () => {
    const text = (file: string): string => fs.readFileSync(path.join(SRC, '..', file), 'utf8');
    expect((JSON.parse(text('package.json')) as { scripts: Record<string, string> }).scripts['build:main']).toContain('scripts/build-main.js');
    expect((JSON.parse(text('tsconfig.main.json')) as { exclude: string[] }).exclude).toEqual(expect.arrayContaining(['src/main/trial/**', 'src/shared/audio/loops-from-words/**']));
    expect(text('vite.config.mts')).toContain("trialPanelsPlugin('desktop')");
    const pack = text('scripts/release-before-pack.js');
    expect(pack.indexOf('assertNoTrial(')).toBeGreaterThan(0);
    expect(pack.indexOf('assertNoTrial(')).toBeLessThan(pack.indexOf('electronPlatformName'));
  });
});
