/**
 * @jest-environment node
 *
 * What a render names about a plugin is told in words wherever a file or a frozen sound comes out of it: the two
 * export tools, the Scenes list's Export and a panel's own export. A code this app does not know is told too.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const mockToast = jest.fn();
let mockUserData = '';
jest.mock('../../toast-helper', () => ({ toast: { warning: (...a: unknown[]) => mockToast(...a) } }));
jest.mock('../../../shared/paths', () => ({
  ...(jest.requireActual('../../../shared/paths') as object),
  getConsistentUserDataPath: () => mockUserData,
}));
jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn(), removeHandler: jest.fn() },
  app: { getPath: jest.fn().mockReturnValue('/mock/path'), getVersion: (): string => '0.0.0-test', getName: (): string => 'sas-test' },
  BrowserWindow: { getAllWindows: jest.fn(() => []) },
}));
type Work = (report: (percent: number, label: string) => void) => Promise<unknown>;
jest.mock('../../services/async-job-helper', () => ({ startAsyncJob: (_job: unknown, work: Work) => work(() => undefined) }));

import { CORE_EXPORT_TOOL_HANDLERS } from '../core/core-export-handlers';
import { runCoreRouted } from '../../services/core-routed-call';
import { _setCoreExportDepsForTests, coreExportSceneIpc } from '../../services/core-scene-export';
import { CORE_EXPORT_HOST_HANDLERS } from '../../services/core-export-host';
import { coreHostingKit } from '../../services/core-plugin-hosting';
import { renderPluginWarnings } from '../../services/core-playback-notices';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { findCoreScene } from '../../services/core-document';
import { installFakeCore, uninstallFakeCore } from '../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../services/__tests__/fixtures/core-s3-transcripts';

const SAID = /did not answer in time, so the last change you made in it may be missing from the file\. Export again to include it\..*plugin advisory \(somethingNew\): it hums/s;
const NAMED = /"TAL-BassLine-101" on "Bass" did not answer/;
let dir: string;

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  installFakeCore();
  mockToast.mockClear();
  mockUserData = dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notices-'));
  const rendered = path.join(dir, 'render.wav');
  fs.writeFileSync(rendered, 'render');
  _setCoreExportDepsForTests({
    engine: async () => ({
      sceneRenderOnly: async () => ({
        ok: true,
        data: {
          success: true, outputPath: rendered, durationSeconds: 8, fileSizeBytes: 6,
          pluginNotices: [
            { slotId: IDS.slotBassSynth, trackId: IDS.bass, code: 'pluginStateNotRead' },
            { code: 'somethingNew', reason: 'it hums' },
          ],
        },
      }),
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

describe('a plugin that did not hand over its present settings to a render', () => {
  it.each(['export_audio', 'export_track_audio'])('%s says which one, on which track, and what to do', async (tool) => {
    const scene = findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene;
    const output = path.join(dir, 'x.wav');
    const params = tool === 'export_audio' ? { scene: scene.name, output } : { track: IDS.bass, output };
    const r = (await runCoreRouted(tool, () => CORE_EXPORT_TOOL_HANDLERS[tool](params))) as unknown as { ok: boolean; data: { changes: { warnings: string[]; pluginNotices: { code: string }[] } } };
    expect(r.ok).toBe(true);
    const { warnings, pluginNotices } = r.data.changes;
    expect(warnings.join(' ')).toMatch(SAID);
    expect(warnings.join(' ')).toMatch(NAMED);
    expect(pluginNotices.map(({ code }) => code)).toEqual(['pluginStateNotRead', 'somethingNew']);
  });

  it('the Scenes list\'s Export answers with the words, and no code', async () => {
    const r = await coreExportSceneIpc(IDS.verse, 'Verse', async () => path.join(dir, 'x.wav'));
    expect(r).toMatchObject({ success: true, warning: expect.stringMatching(SAID) });
    expect(r).toMatchObject({ warning: expect.not.stringContaining('PLUGIN_') });
  });

  it('a panel\'s export of its track tells it in a toast', async () => {
    const track = findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene.tracks.find(({ id }) => id === IDS.bass)!;
    jest.spyOn(coreHostingKit, 'ownedTrack').mockReturnValue({ track } as never);
    const call = { pluginId: 'a-panel', activeSceneId: IDS.verse, projectRef: activeCoreDocument()!.state.id };
    await CORE_EXPORT_HOST_HANDLERS.exportTrackAudio(call as never, [IDS.bass]);
    expect(mockToast).toHaveBeenCalledWith('Track exported', expect.stringMatching(SAID), expect.any(Number));
  });

  it('a freeze says to freeze again', () => {
    const [words] = renderPluginWarnings([{ slotId: IDS.slotBassSynth, ownerId: IDS.bass, code: 'pluginStateNotRead', reason: null }], null, 'freeze');
    expect(words).toMatch(/missing from the frozen sound\. Unfreeze the track and freeze it again/);
  });
});
