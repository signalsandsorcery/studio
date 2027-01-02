/** @jest-environment node */
/** Desktop's Export dialog is told of a Mute or Solo that was left on in the Arranger. */
const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
const read = jest.fn();
jest.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => '0.0.0' },
  ipcMain: { handle: (name: string, handler: (...args: unknown[]) => Promise<unknown>) => handlers.set(name, handler), on: () => undefined, removeHandler: () => undefined },
  BrowserWindow: { getAllWindows: () => [] }, dialog: {}, shell: {},
}));
jest.mock('../core-project-state', () => ({ ...jest.requireActual('../core-project-state'), getCurrentCoreProject: () => ({ uuid: 'p', name: 'Song' }) }));
jest.mock('../core-arrangement-doc', () => ({ ...jest.requireActual('../core-arrangement-doc'), readCoreArrangement: read }));
jest.mock('../core-document-runtime', () => ({ ...jest.requireActual('../core-document-runtime'), activeCoreDocument: () => ({ doc: { project: {} } }) }));
jest.mock('../core-document', () => ({ ...jest.requireActual('../core-document'), coreScenes: () => [{ position: 0, scene: { tracks: [{ id: 'a1', busId: 'bus', muted: false }, { id: 'b1', busId: 'x', muted: false }], buses: [{ id: 'bus', muted: true }] } }] }));
jest.mock('../../tools/core/core-transport-handlers', () => ({ runningCoreExportJobId: () => null }));
jest.mock('../arranger/export-name', () => ({ exportNameFor: () => 'Song Bounce' }));

import { registerArrangementHandlers } from '../../ipc-handlers/arrangement';

const ask = async (): Promise<unknown> => handlers.get('arrangement:exportContext')!({});
beforeAll(() => registerArrangementHandlers());

it('names the row whose Solo is on, the rows it silences and the scene it empties', async () => {
  const catalog = {
    scenes: [{ id: 'a', name: 'Verse', loopBars: 4, meter: '4/4' }, { id: 'b', name: 'Drop', loopBars: 4, meter: '4/4' }],
    tracks: [{ id: 'a1', homeSceneId: 'a', name: 'Lead' }, { id: 'b1', homeSceneId: 'b', name: 'Kick' }],
  };
  const variants = { va: { id: 'va', sceneId: 'a', lengthBars: 4, newLayers: 'on', layers: {} }, vb: { id: 'vb', sceneId: 'b', lengthBars: 4, newLayers: 'on', layers: {} } };
  const instances = { ia: { id: 'ia', orderKey: 'a0', variantId: 'va' }, ib: { id: 'ib', orderKey: 'a1', variantId: 'vb' } };
  read.mockResolvedValueOnce({ ok: true, data: { doc: { variants, instances, trackStates: { a1: { soloed: true } } }, catalog } });
  expect(await ask()).toMatchObject({ ok: true, data: { soloedRows: [{ name: 'Lead (Verse)' }], silencedRows: [{ name: 'Kick (Drop)' }], silentScenes: [{ name: 'Drop' }], heardAnyway: [{ name: 'Lead (Verse)' }], defaultName: 'Song Bounce' } });
});

it('opens all the same when the arrangement cannot be read', async () => {
  read.mockRejectedValueOnce(new Error('busy'));
  expect(await ask()).toMatchObject({ ok: true, data: { silencedRows: [], silentScenes: [] } });
});
