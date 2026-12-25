/**
 * @jest-environment node
 *
 * The page's build refuses to make a page without the module of its delay, chorus, filter, drive and tremolo, or with
 * another one than the page accepts.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { fxRackSha256, fxRackPlugin } = require('../check-fx-rack') as {
  fxRackSha256(app: string): string;
  fxRackPlugin(app?: string): { apply: string; buildStart(): void };
};

let app = '';
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const pin = { source: 'the source', rustc: 'rustc 1.2.3 (abc 2026-01-01)', sha256: sha('the effects') };
const put = (bytes: string, built?: object): void => {
  fs.writeFileSync(path.join(app, 'public/fx-rack/fx_rack.wasm'), bytes);
  if (built) fs.writeFileSync(path.join(app, 'public/fx-rack/fx_rack.json'), JSON.stringify(built));
};
const build = (): void => fxRackPlugin(app).buildStart();
beforeEach(() => {
  app = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-rack-'));
  for (const dir of ['src/renderer/services', 'public/fx-rack']) fs.mkdirSync(path.join(app, dir), { recursive: true });
  fs.writeFileSync(path.join(app, 'src/renderer/services/browserFxRack.pin.json'), JSON.stringify(pin));
});
afterEach(() => fs.rmSync(app, { recursive: true, force: true }));

it('ends the build without the file, and says what is then not heard and how to make it', () => {
  expect(build).toThrow(/are missing: public\/fx-rack\/fx_rack\.wasm.*delay, chorus, filter, drive or tremolo is not heard.*npm run build:web-modules.*rustc 1\.2\.3 with/);
  expect(fxRackSha256(app)).toBe('');
});

it('takes the published module', () => {
  put('the effects');
  expect(build).not.toThrow();
  expect(fxRackSha256(app)).toBe(pin.sha256);
});

it('takes one that was built here from the same source with the same compiler, and the page learns its digest', () => {
  put('other bytes', { ...pin, sha256: sha('other bytes') });
  expect(build).not.toThrow();
  expect(fxRackSha256(app)).toBe(sha('other bytes'));
});

it.each([
  ['nothing says what it is', undefined],
  ['it is of another source', { ...pin, source: 'older', sha256: sha('other bytes') }],
  ['it is of another compiler', { ...pin, rustc: 'rustc 1.0.0', sha256: sha('other bytes') }],
  ['the file was changed after it was built', { ...pin, sha256: sha('what was built') }],
])('ends the build with another file: %s', (_, built) => {
  put('other bytes', built);
  expect(build).toThrow(/is not built from this source.*npm run build:web-modules/);
  expect(fxRackSha256(app)).toBe('');
});

it('is part of the page\'s build, only when a page is built', () => {
  expect(fxRackPlugin(app).apply).toBe('build');
  const config = fs.readFileSync(path.resolve(__dirname, '../../vite.browser.config.mts'), 'utf8');
  expect(config).toMatch(/plugins: \[[^\]]*fxRackPlugin\(\),/);
  expect(config).toContain("'process.env.FX_RACK_SHA256': JSON.stringify(fxRackSha256())");
});

it('is built by the command that builds the loop engine: whoever builds the page as before gets both modules', () => {
  const { scripts } = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8')) as { scripts: Record<string, string> };
  expect(scripts['build:web-modules']).toBe('node ./scripts/build-loop-web.js && node ./scripts/build-fx-rack.js');
  expect(scripts['build:loop-web']).toBe('npm run build:web-modules');
});

it('the module and what says where it came from are never committed', () => {
  const ignored = fs.readFileSync(path.resolve(__dirname, '../../.gitignore'), 'utf8').split('\n');
  expect(ignored).toEqual(expect.arrayContaining(['public/fx-rack/*.wasm', 'public/fx-rack/fx_rack.json']));
});
