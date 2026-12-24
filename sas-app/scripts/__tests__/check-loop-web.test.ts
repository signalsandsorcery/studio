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
const { loopEngineProblem, loopEnginePlugin } = require('../check-loop-web') as {
  loopEngineProblem(app: string): string | null;
  loopEnginePlugin(app?: string): { apply: string; buildStart(): void };
};

let app = '';
const engine = 'public/loop-web/loop_web.wasm';
beforeEach(() => {
  app = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-web-'));
  for (const dir of ['src/renderer/services', 'public/loop-web']) fs.mkdirSync(path.join(app, dir), { recursive: true });
  const sha256 = createHash('sha256').update('the engine').digest('hex');
  fs.writeFileSync(path.join(app, 'src/renderer/services/browserLoopEngine.pin.json'), JSON.stringify({ rustc: 'rustc 1.2.3 (abc 2026-01-01)', sha256 }));
});
afterEach(() => fs.rmSync(app, { recursive: true, force: true }));

it('ends the build without the file, and says how to make it', () => {
  expect(() => loopEnginePlugin(app).buildStart()).toThrow(/is missing: public\/loop-web\/loop_web\.wasm.*npm run build:loop-web.*rustc 1\.2\.3 with/);
});

it('ends the build with another file', () => {
  fs.writeFileSync(path.join(app, engine), 'an older engine');
  expect(() => loopEnginePlugin(app).buildStart()).toThrow(/is not the loop engine of this source.*npm run build:loop-web/);
});

it('lets the build go on with the right one', () => {
  fs.writeFileSync(path.join(app, engine), 'the engine');
  expect(loopEngineProblem(app)).toBeNull();
  expect(() => loopEnginePlugin(app).buildStart()).not.toThrow();
});

it('is part of the page\'s build', () => {
  expect(fs.readFileSync(path.resolve(__dirname, '../../vite.browser.config.mts'), 'utf8')).toMatch(/plugins: \[react\(\), studioGatewayMirrorPlugin\(\), loopEnginePlugin\(\),/);
});
