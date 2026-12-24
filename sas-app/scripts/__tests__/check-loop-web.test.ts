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
const { loopEngineSha256, loopEnginePlugin } = require('../check-loop-web') as {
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
