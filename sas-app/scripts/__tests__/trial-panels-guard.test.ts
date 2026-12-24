/** A panel that is only for trying is in no published page: not by an import, not by a build with a wrong setting, and the finished page is searched for it. */
import fs from 'fs';
import path from 'path';

import { PANEL_ID } from '../../src/shared/audio/loops-from-words/name';
import { TRIAL_PANELS } from '../../src/renderer/trial-panels';

interface Built { type: 'chunk' | 'asset'; fileName: string; code?: string; source?: string | Uint8Array; modules?: Record<string, object> }
interface Plugin { resolveId(source: string): string | null; generateBundle(this: { error(words: string): never }, options: object, bundle: Record<string, Built>): void }
const { TRIALS, trialOf, trialPanelsPlugin } = require('../trial-panels') as {
  TRIALS: Record<string, { file: string; folders: string[]; marks: string[] }>;
  trialOf(env: Record<string, string>): object | null;
  trialPanelsPlugin(env: Record<string, string>): Plugin;
};
const SRC = path.resolve(__dirname, '../../src');
const TRYING = { STUDIO_TRY: 'loops-from-words', STUDIO_BASE: '/studio/try/' };

const build = (env: Record<string, string>, ...files: Built[]): void =>
  trialPanelsPlugin(env).generateBundle.call({ error: (words) => { throw Error(words); } }, {}, Object.fromEntries(files.map((file) => [file.fileName, file])));
const page: Built = { type: 'chunk', fileName: 'assets/main.js', code: 'const a="@signalsandsorcery/loops"', modules: { '/x/sas-app/src/renderer/trial-panels.ts': {} } };

function* sources(folder: string): Generator<string> {
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    const file = path.join(folder, entry.name);
    if (entry.isDirectory()) { if (entry.name !== 'node_modules') yield* sources(file); }
    else if (/\.(ts|tsx|js|mts)$/.test(entry.name)) yield file;
  }
}

it('nothing in the app imports a panel that is only for trying', () => {
  expect(TRIAL_PANELS).toEqual([]);
  const own = (file: string): boolean => /[\\/]loops-from-words[\\/]/.test(file);
  const importing = [...sources(SRC)].filter((file) => !own(file) && /(from|import|require)\s*\(?\s*['"][^'"]*loops-from-words/.test(fs.readFileSync(file, 'utf8')));
  expect(importing).toEqual([]);
});

it('a published page is refused when its finished files contain any of the panel', () => {
  expect(() => build({}, page)).not.toThrow();
  const refused = /only for trying is in the published page: assets\/x/;
  expect(() => build({}, page, { type: 'chunk', fileName: 'assets/x.js', code: `x("${PANEL_ID}")`, modules: {} })).toThrow(refused);
  expect(() => build({}, page, { type: 'chunk', fileName: 'assets/x.js', code: '', modules: { '/a/src/shared/audio/loops-from-words/cut.ts': {} } })).toThrow(refused);
  // The worker's code comes as a file without a list of modules.
  expect(() => build({}, page, { type: 'asset', fileName: 'assets/x-worker.js', source: Buffer.from('"sas-word-loops"') })).toThrow(refused);
});

it('the marks that are searched for are in the panel\'s own files', () => {
  for (const { file, marks } of Object.values(TRIALS)) {
    const own = [file, ...sources(path.join(SRC, 'renderer/components/loops-from-words')), ...sources(path.join(SRC, 'shared/audio/loops-from-words'))]
      .map((name) => fs.readFileSync(name, 'utf8')).join('\n');
    expect(marks.filter((mark) => !own.includes(mark))).toEqual([]);
  }
  expect(TRIALS['loops-from-words'].marks).toContain(PANEL_ID);
});

it('a page for trying has another address, holds the panel, and is asked for by name', () => {
  expect(trialOf({})).toBeNull();
  for (const base of ['', '/studio', '/studio/', 'studio/']) expect(() => trialOf({ ...TRYING, STUDIO_BASE: base })).toThrow('cannot have the address of the published one');
  expect(() => trialOf({ ...TRYING, STUDIO_TRY: 'constructor' })).toThrow('names no panel');
  expect(trialPanelsPlugin({}).resolveId('../trial-panels')).toBeNull();
  const file = trialPanelsPlugin(TRYING).resolveId('../trial-panels')!;
  expect(fs.existsSync(file)).toBe(true);
  expect(trialPanelsPlugin(TRYING).resolveId('../panels')).toBeNull();
  expect(() => build(TRYING, page)).toThrow('does not contain it');
});

it('the page\'s build uses it, and keeps a page for trying out of the published folder', () => {
  const config = fs.readFileSync(path.join(SRC, '../vite.browser.config.mts'), 'utf8');
  expect(config).toContain('plugins: [trialPanelsPlugin()');
  expect(config).toContain("trialOf() ? 'dist/browser-try' : 'dist/browser'");
});
