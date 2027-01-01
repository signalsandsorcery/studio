/**
 * @jest-environment node
 *
 * S-300: an export whose plug-in was not ready waits and renders once more; a plug-in that stays away is named.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn(), removeHandler: jest.fn() },
  app: { getPath: jest.fn().mockReturnValue('/mock/path'), getVersion: (): string => '0.0.0-test', getName: (): string => 'sas-test' },
  BrowserWindow: { getAllWindows: jest.fn(() => []) },
}));
const mockLabels: string[] = [];
type Work = (report: (percent: number, label: string) => void) => Promise<unknown>;
jest.mock('../../services/async-job-helper', () => ({ startAsyncJob: (_job: unknown, work: Work) => work((_p, label) => { mockLabels.push(label); }) }));

import { CORE_EXPORT_TOOL_HANDLERS } from '../core/core-export-handlers';
import { runCoreRouted } from '../../services/core-routed-call';
import { _setCoreExportDepsForTests, coreBounceTrack, coreExportSceneIpc, WAITING_FOR_PLUGINS } from '../../services/core-scene-export';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { findCoreScene } from '../../services/core-document';
import { annotateSandboxSilencedRender } from '../../../audio-engine/render-sandbox-silenced';
import { markPluginInstancesChanged, setQuietPeriodForTests } from '../../../audio-engine/plugin-quiet-period';
import { installFakeCore, uninstallFakeCore } from '../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../services/__tests__/fixtures/core-s3-transcripts';

const UNCONFIRMED = { success: false, outputPath: '/x', errorCode: 'RENDER_PREPARE_UNCONFIRMED', prepareUnconfirmed: ['Replika'] };
const SILENCED = { success: false, outputPath: '/x', errorCode: 'RENDER_SANDBOX_SILENCED', sandboxSilenced: [{ plugin: 'Kontakt 8', trackId: '1' }] };
const NOT_READY = { success: false, outputPath: '', errorCode: 'PLUGINS_NOT_READY', retryable: true, errorMessage: 'Serum was not ready in time' };
const OTHER = { success: false, outputPath: '', errorCode: 'AUDIO_READ_FAILED', retryable: true, errorMessage: 'a clip could not be read' };

let dir: string;
let now: number;
let renders: number;
let locked: boolean;
let paused: number[];
let onPause: () => void;
/** What the engine answers, render by render; after these it renders. */
let answers: object[];

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  installFakeCore();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retry-'));
  const rendered = path.join(dir, 'render.wav');
  fs.writeFileSync(rendered, 'render');
  [now, renders, locked, paused, answers] = [1_000_000, 0, false, [], []];
  onPause = (): void => undefined;
  mockLabels.length = 0;
  setQuietPeriodForTests({ now: () => now });
  _setCoreExportDepsForTests({
    engine: async () => ({
      sceneRenderOnly: async () => {
        const data = answers[renders++] ?? { success: true, outputPath: rendered, durationSeconds: 8, fileSizeBytes: 6 };
        return annotateSandboxSilencedRender({ ok: true, data } as never, 'test'); // as the bridge does
      },
    }),
    sampleRate: async () => 48_000,
    withRenderLock: async (_kind, fn) => { locked = true; try { return await fn(); } finally { locked = false; } },
    pause: async (ms) => { expect(locked).toBe(false); paused.push(ms); now += ms; onPause(); },
  });
});
afterEach(() => {
  _setCoreExportDepsForTests(null);
  setQuietPeriodForTests(null);
  uninstallFakeCore();
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const TOOLS = ['export_audio', 'export_track_audio'];
const run = async (tool: string): Promise<{ ok: boolean; error?: string }> => {
  const scene = findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene;
  const output = path.join(dir, 'x.wav');
  const params = tool === 'export_audio' ? { scene: scene.name, output } : { track: IDS.bass, output };
  return (await runCoreRouted(tool, () => CORE_EXPORT_TOOL_HANDLERS[tool](params))) as never;
};
const exported = (): boolean => fs.existsSync(path.join(dir, 'x.wav'));

describe.each(TOOLS)('%s', (tool) => {
  it.each([['not prepared', UNCONFIRMED], ['dropped out', SILENCED], ['not ready', NOT_READY]])('renders once more after a pause when a plug-in was %s', async (_label, refusal) => {
    answers = [refusal];
    expect((await run(tool)).ok).toBe(true);
    expect([renders, paused]).toEqual([2, [2000]]);
    expect(exported()).toBe(true);
    expect(mockLabels).toContain(WAITING_FOR_PLUGINS);
  });

  it('waits until the plug-ins that load have had their time, and no longer than its limit', async () => {
    answers = [UNCONFIRMED];
    markPluginInstancesChanged('project.load');
    await run(tool);
    expect(paused.reduce((a, b) => a + b, 0)).toBe(30_000);
    [renders, paused] = [0, []];
    fs.rmSync(path.join(dir, 'x.wav'));
    onPause = (): void => markPluginInstancesChanged('plugin.load'); // another one starts to load again and again
    expect((await run(tool)).ok).toBe(true);
    expect(paused.reduce((a, b) => a + b, 0)).toBe(47_000);
  });

  it.each([
    [UNCONFIRMED, "Replika didn't get ready in time for the render; try again."],
    [SILENCED, 'Kontakt 8 dropped out during the render; try again.'],
  ])('a plug-in that stays away is named after the second try, and no file is made', async (refusal, sentence) => {
    answers = [refusal, refusal, refusal];
    const r = await run(tool);
    expect(r.ok).toBe(false);
    expect(r.error).toContain(sentence);
    expect(renders).toBe(2);
    expect(exported()).toBe(false);
  });

  it('any other failure ends it at once', async () => {
    answers = [OTHER];
    const r = await run(tool);
    expect(r.error).toContain('a clip could not be read');
    expect([renders, paused]).toEqual([1, []]);
  });
});

it("the Scenes list's Export does the same", async () => {
  answers = [UNCONFIRMED];
  expect(await coreExportSceneIpc(IDS.verse, 'Verse', async () => path.join(dir, 'x.wav'))).toMatchObject({ success: true });
  expect(renders).toBe(2);
});

it('nothing renders again when the project was closed during the wait', async () => {
  answers = [UNCONFIRMED];
  onPause = (): void => uninstallFakeCore();
  expect((await run('export_track_audio')).ok).toBe(false);
  expect(renders).toBe(1);
});

it('a bounce nobody asked for (the onset reading) tries once, as before', async () => {
  answers = [UNCONFIRMED];
  await expect(coreBounceTrack(IDS.bass)).rejects.toThrow('Replika');
  expect([renders, paused]).toEqual([1, []]);
});
