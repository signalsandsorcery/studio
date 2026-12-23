/**
 * @jest-environment node
 *
 * What the user and the tools are told about a file: a rendered preview's address opens the file it names, and the
 * scan's progress names the plug-in, not its whole path, on Windows as elsewhere.
 */
import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn(), removeHandler: jest.fn() },
  app: { getPath: jest.fn().mockReturnValue('/mock/path'), getVersion: (): string => '0.0.0-test', getName: (): string => 'sas-test' },
  BrowserWindow: { getAllWindows: jest.fn(() => []) },
}));

import { runCoreRouted } from '../../services/core-routed-call';
import { _setCoreExportDepsForTests, coreGetOrRenderPreview } from '../../services/core-scene-export';
import { scanProgressMessage } from '../../services/core-first-scan';
import { installFakeCore, uninstallFakeCore } from '../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../services/__tests__/fixtures/core-s3-transcripts';

let dir: string;
let rendered: string;

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  installFakeCore();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paths shown Käse #1 '));
  rendered = path.join(dir, 'render.wav');
  fs.writeFileSync(rendered, 'the render');
  _setCoreExportDepsForTests({
    engine: async () => ({
      sceneRenderOnly: async () => ({ ok: true, data: { success: true, outputPath: rendered, durationSeconds: 8, fileSizeBytes: 10 } }),
    }),
    sampleRate: async () => 48_000,
    withRenderLock: async (_kind, fn) => fn(),
  });
});

afterEach(() => {
  _setCoreExportDepsForTests(null);
  uninstallFakeCore();
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

it("a preview's address opens the rendered file, fresh and reused", async () => {
  const preview = (refresh: boolean) => runCoreRouted('render_preview', () => coreGetOrRenderPreview({ sceneId: IDS.verse, refresh }));
  for (const [refresh, cacheHit] of [[true, false], [false, true]] as const) {
    const p = (await preview(refresh)) as { url: string; cacheHit: boolean };
    expect(p.cacheHit).toBe(cacheHit);
    expect(fs.readFileSync(fileURLToPath(p.url), 'utf8')).toBe('the render');
  }
});

it.each([
  'C:\\Program Files\\Common Files\\VST3\\Some Synth.vst3',
  '\\\\studio-pc\\plugins\\Some Synth.vst3\\',
  '/Library/Audio/Plug-Ins/VST3/Some Synth.vst3',
])('the scan names the plug-in at %s', (at) => {
  expect(scanProgressMessage({ phase: 'probing', done: 2, total: 9, path: at } as Parameters<typeof scanProgressMessage>[0])).toBe('Checking plugin 3 of 9: Some Synth');
});
