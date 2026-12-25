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
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { TRIALS, trialOf, trialPanelsPlugin, trialFilesIn, assertNoTrial } = require('../trial-panels') as {
  TRIALS: Record<string, { web: string; desktop: string; pageStart: string; main: Record<string, string>; folders: string[]; marks: string[] }>;
  trialOf(host: Host, env: Record<string, string>): object | null;
  trialPanelsPlugin(host: Host, env: Record<string, string>): Plugin;
  trialFilesIn(folder: string): string[];
  assertNoTrial(folder: string): void;
};
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { clearTrial, putTrial } = require('../build-main') as { clearTrial(dist: string): void; putTrial(dist: string, trial: object): void };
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
  for (const { web, desktop, pageStart, main, marks } of Object.values(TRIALS)) {
    const replaced = Object.entries(main).flatMap(([file, its]) => [file.replace(/js$/, 'ts'), `${path.join(path.dirname(file), its)}.ts`]).map((file) => path.join(SRC, file));
    expect([web, desktop, pageStart, ...replaced].filter((file) => !fs.existsSync(file))).toEqual([]);
    const own = ['renderer/components/loops-from-words', 'shared/audio/loops-from-words', 'main/trial'].flatMap((folder) => [...sources(path.join(SRC, folder))])
      .map((name) => fs.readFileSync(name, 'utf8')).join('\n');
    expect(marks.filter((mark) => !own.includes(mark))).toEqual([]);
  }
  expect(TRIALS['loops-from-words'].marks).toContain(PANEL_ID);
});

it('no other file names the normal app\'s folders or ports: a test build would use them', () => {
  const allowed = new Set([
    'shared/app-identity.ts', 'main/trial/identity.ts',
    'main/packaged-smoke-contract.ts', 'main/packaged-smoke-guard.ts', // a check of the published app, in a home of its own
    'main/services/trial-core-guards.ts', // keeps a test engine away from the real folder
    'main/services/audio-engine-manager.ts', // the folder that the engine itself looks for, in the home it is given
  ]);
  // A folder in a path that is put together or written out, and a port.
  const names = /join\(.*['"`]\.?(signals-and-sorcery|Signals (and|&) Sorcery( Exports)?)['"`]|(Application Support|Roaming|\.config|Music)\/(signals-and-sorcery|Signals)|\b(9998|7655|19100)\b(?!\])/;
  const found = [...sources(SRC)].filter((file) => !/__tests__|\.test\.|[\\/](polyfills|styles)[\\/]/.test(file)).flatMap((file) => {
    const name = path.relative(SRC, file).replace(/\\/g, '/');
    if (allowed.has(name)) return [];
    const code = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    return code.split('\n').filter((line) => names.test(line) && !/INPUTS: |examples: /.test(line)) // what is only told to an agent
      .map((line) => `${name}: ${line.trim().slice(0, 150)}`);
  });
  expect(found).toEqual([]);
});

it('a page for trying has another address, holds the panel, and is asked for by name', () => {
  expect([trialOf('web', {}), trialOf('desktop', {})]).toEqual([null, null]);
  for (const base of ['', '/studio', '/studio/', 'studio/']) expect(() => trialOf('web', { ...TRYING, STUDIO_BASE: base })).toThrow('cannot have the address of the published one');
  expect(() => trialOf('desktop', { STUDIO_TRY: 'constructor' })).toThrow('names no panel');
  expect(trialPanelsPlugin('web', {}).resolveId('../trial-panels')).toBeNull();
  expect(trialPanelsPlugin('web', TRYING).resolveId('../trial-panels')).toBe(TRIALS['loops-from-words'].web);
  expect(trialPanelsPlugin('desktop', { STUDIO_TRY: 'loops-from-words' }).resolveId('../trial-panels')).toBe(TRIALS['loops-from-words'].desktop);
  expect(trialPanelsPlugin('web', TRYING).resolveId('../panels')).toBeNull();
  // Only a build that says so can reach the service that costs.
  const PAID = '../../../shared/audio/loops-from-words/paid';
  expect(trialPanelsPlugin('web', TRYING).resolveId(PAID)).toBeNull();
  expect(trialPanelsPlugin('web', { ...TRYING, STUDIO_TRY_PAID: 'yes' }).resolveId(PAID)).toBeNull();
  expect(trialPanelsPlugin('web', { ...TRYING, STUDIO_TRY_PAID: '1' }).resolveId(PAID)).toMatch(/paid-on\.ts$/);
  expect(() => trialOf('web', { STUDIO_TRY_PAID: '1' })).toThrow('set STUDIO_TRY too');
  // The window of a test build says so too. A page has its own address, and the names of the normal one.
  expect(trialPanelsPlugin('desktop', { STUDIO_TRY: 'loops-from-words' }).resolveId('../../shared/app-identity')).toBe(path.join(SRC, 'main/trial/identity.ts'));
  // A page gets a store of its own before anything is read from it.
  expect([trialPanelsPlugin('web', TRYING), trialPanelsPlugin('web', {})].map((one) => one.resolveId('./page-start'))).toEqual([TRIALS['loops-from-words'].pageStart, null]);
  expect(fs.readFileSync(path.join(SRC, 'renderer/browserMain.ts'), 'utf8')).toMatch(/^import '\.\/page-start';/);
  expect([trialPanelsPlugin('desktop', {}), trialPanelsPlugin('web', TRYING)].map((one) => one.resolveId('../../shared/app-identity'))).toEqual([null, null]);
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

  it('of a test build has the test build\'s own name and start, and the next published one has neither', () => {
    for (const [file, text] of Object.entries({
      'main/trial-panels.js': 'exports.is = "published"', 'main/app-start.js': 'exports.is = "published"', 'shared/app-identity.js': 'exports.is = "published"',
      'main/trial/loops.js': 'exports.is = "loops"', 'main/trial/start.js': 'exports.is = "start"', 'main/trial/identity.js': 'exports.is = "signals-and-sorcery-test"',
    })) put(file, text);
    put('shared/audio/loops-from-words/paid.js', 'exports.PAID = false');
    put('shared/audio/loops-from-words/paid-on.js', 'exports.PAID = true');
    const paid = path.join(dist, 'shared/audio/loops-from-words/paid.js');
    putTrial(dist, TRIALS['loops-from-words'], {});
    expect(fs.readFileSync(paid, 'utf8')).toContain('false');
    putTrial(dist, TRIALS['loops-from-words'], { STUDIO_TRY_PAID: '1' });
    expect(fs.readFileSync(paid, 'utf8')).toContain('./paid-on');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const is = (file: string): string => (require(path.join(dist, file)) as { is: string }).is;
    expect([is('main/trial-panels.js'), is('main/app-start.js'), is('shared/app-identity.js')]).toEqual(['loops', 'start', 'signals-and-sorcery-test']);
    expect(() => assertNoTrial(dist)).toThrow('only for trying is in this app');
    // It has its folder before any other file of the app is read, since many of them open something of it.
    const imports = [...fs.readFileSync(path.join(SRC, 'main/index.ts'), 'utf8').matchAll(/^import (?!type).*?'([^']+)'/gm)].map(([, from]) => from);
    expect(imports.slice(0, 2)).toEqual(['./packaged-smoke-bootstrap', './app-start']);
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
