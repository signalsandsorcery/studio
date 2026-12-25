/**
 * @jest-environment node
 *
 * The page's build refuses to make a page without its loop engine, or with another one than the page accepts.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { loopEngineSha256, loopEnginePlugin, loopSource, lockedWith } = require('../check-loop-web') as {
  loopSource(native?: string): string;
  lockedWith(lock: string, names: string[]): string[];
  loopEngineSha256(app: string): string;
  loopEnginePlugin(app?: string): { apply: string; buildStart(): void };
};

let app = '';
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const pin = { source: 'the source', rustc: 'rustc 1.2.3 (abc 2026-01-01)', sha256: sha('the engine') };
const put = (bytes: string, built?: object): void => {
  fs.writeFileSync(path.join(app, 'public/loop-web/loop_web.wasm'), bytes);
  if (built) fs.writeFileSync(path.join(app, 'public/loop-web/loop_web.json'), JSON.stringify(built));
};
const build = (): void => loopEnginePlugin(app).buildStart();
beforeEach(() => {
  app = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-web-'));
  for (const dir of ['src/renderer/services', 'public/loop-web']) fs.mkdirSync(path.join(app, dir), { recursive: true });
  fs.writeFileSync(path.join(app, 'src/renderer/services/browserLoopEngine.pin.json'), JSON.stringify(pin));
});
afterEach(() => fs.rmSync(app, { recursive: true, force: true }));

it('ends the build without the file, and says how to make it', () => {
  expect(build).toThrow(/is missing: public\/loop-web\/loop_web\.wasm.*npm run build:loop-web.*rustc 1\.2\.3 with/);
  expect(loopEngineSha256(app)).toBe('');
});

it('takes the published module', () => {
  put('the engine');
  expect(build).not.toThrow();
  expect(loopEngineSha256(app)).toBe(pin.sha256);
});

it('takes one that was built here from the same source with the same compiler, and the page learns its digest', () => {
  put('other bytes', { ...pin, sha256: sha('other bytes') });
  expect(build).not.toThrow();
  expect(loopEngineSha256(app)).toBe(sha('other bytes'));
});

it.each([
  ['nothing says what it is', undefined],
  ['it is of another source', { ...pin, source: 'older', sha256: sha('other bytes') }],
  ['it is of another compiler', { ...pin, rustc: 'rustc 1.0.0', sha256: sha('other bytes') }],
  ['the file was changed after it was built', { ...pin, sha256: sha('what was built') }],
])('ends the build with another file: %s', (_, built) => {
  put('other bytes', built);
  expect(build).toThrow(/is not the loop engine of this source.*npm run build:loop-web/);
  expect(loopEngineSha256(app)).toBe('');
});

it('is part of the page\'s build', () => {
  const config = fs.readFileSync(path.resolve(__dirname, '../../vite.browser.config.mts'), 'utf8');
  expect(config).toMatch(/plugins: \[webPanelsPlugin\(\), react\(\), studioGatewayMirrorPlugin\(\), loopEnginePlugin\(\),/);
  expect(config).toContain("'process.env.LOOP_ENGINE_SHA256': JSON.stringify(loopEngineSha256())");
});

describe('the source that the pin names', () => {
  const native = path.resolve(__dirname, '../../../sas-native-tools');
  const read = (file: string): string => fs.readFileSync(path.join(native, file), 'utf8');

  it('is the one that is here: after a change of it the engine is built again with --pin', () => {
    const { source } = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../src/renderer/services/browserLoopEngine.pin.json'), 'utf8')) as { source: string };
    expect(loopSource()).toBe(source);
  });

  it('moves with what the engine is built from, and with nothing else of the audio tool', () => {
    const copy = path.join(app, 'native');
    fs.cpSync(native, copy, { recursive: true, filter: (file) => path.basename(file) !== 'target' });
    const was = loopSource(copy);
    const after = (file: string, change: (text: string) => string): string => {
      const text = read(file);
      expect(change(text)).not.toBe(text);
      fs.writeFileSync(path.join(copy, file), change(text));
      const now = loopSource(copy);
      fs.writeFileSync(path.join(copy, file), text);
      return now;
    };
    const more = (text: string): string => `${text}// more\n`;
    for (const file of ['stretch', 'tempo', 'spectrum', 'mix']) expect([file, after(`audio-tool/src/${file}.rs`, more) === was]).toEqual([file, false]);
    expect(after('loop-web/src/lib.rs', more)).not.toBe(was);
    expect(after('audio-tool/src/lib.rs', (text) => text.replace('#[cfg(feature = "tool")]\npub mod decode;', 'pub mod decode;'))).not.toBe(was);
    const lockOf = (name: string) => (text: string): string => text.replace(new RegExp(`(name = "${name}"\nversion = ")`), '$19');
    for (const name of ['rustfft', 'num-complex', 'scriptorium-codec']) expect([name, after('Cargo.lock', lockOf(name)) === was]).toEqual([name, false]);
    for (const file of ['decode', 'cli', 'main', 'master']) expect([file, after(`audio-tool/src/${file}.rs`, more) === was]).toEqual([file, true]);
    expect(after('Cargo.lock', lockOf('scriptorium-flac'))).toBe(was);
    expect(after('audio-tool/Cargo.toml', (text) => text.replace('optional = true', 'optional = true, features = []'))).toBe(was);
  });

  it('takes every package that a needed one needs', () => {
    const one = (name: string, needs: string[]): string => `[[package]]\nname = "${name}"\nversion = "1.0.0"\n${needs.length ? `dependencies = [\n${needs.map((need) => ` "${need}",\n`).join('')}]\n` : ''}\n`;
    const lock = one('a', ['b 1.0.0']) + one('b', ['c']) + one('c', []) + one('d', ['a']);
    expect(lockedWith(lock, ['a']).map((text) => /name = "(.)"/.exec(text)![1])).toEqual(['a', 'b', 'c']);
  });
});
