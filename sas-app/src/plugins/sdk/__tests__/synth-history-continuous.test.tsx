import React from 'react';
import { createHash } from 'node:crypto';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TrackDrawer, type DrawerTab } from '../../../../../sas-plugin-sdk/src/components/TrackDrawer';
import { useGeneratorPanelCore } from '../../../../../sas-plugin-sdk/src/panel-core/useGeneratorPanelCore';
import { createSurgeSoundAdapter } from '../../../../../sas-plugin-sdk/src/panel-core/surge-sound-adapter';
import type { GeneratorPanelAdapter } from '../../../../../sas-plugin-sdk/src/panel-core/adapter.types';
import type { TrackSoundHistory } from '../../../../../sas-plugin-sdk/src/hooks/useSoundHistory';
import type { PluginHost, TrackFreezeState } from '../../../../../sas-plugin-sdk/src/types/plugin-sdk.types';

const TRACK = 'generated-track';
const KEY = 'track:db-fixture:soundHistory';
const CLASS = 'vst3:000000000000000000000000190e4fbd';
const LIVE: TrackFreezeState = {
  frozen: false, stale: false, staleReasons: [], missingDeps: [], deps: [], latentFreshFreeze: false,
};

function floats(...samples: number[]): Buffer {
  const bytes = Buffer.alloc(samples.length * 4);
  samples.forEach((sample, index) => bytes.writeFloatLE(sample, index * 4));
  return bytes;
}

const fingerprint = (pcm: Buffer): string => createHash('sha256').update(pcm).digest('hex');
const PCM_A = fingerprint(floats(0, 0.25, -0.25, 0));
const PCM_B = fingerprint(floats(0, 0.75, -0.75, 0));
const presets = [0.25, 0.75].map((gain, index) => ({
  kind: 'preset' as const, label: index === 0 ? 'Preset A' : 'Preset B',
  state: floats(gain).toString('base64'), stateType: 'raw' as const, instrumentId: CLASS,
}));
const donorNames = ['Donor A', 'Donor B'];

function lane(snapshot?: { history: TrackSoundHistory; live: string }) {
  let history = snapshot?.history;
  let live = snapshot?.live ?? floats(0.5).toString('base64');
  let frozenPcm: Buffer | undefined;
  let freeze = LIVE;
  const livePcm = () => {
    const gain = Buffer.from(live, 'base64').readFloatLE(0);
    return floats(0, gain, -gain, 0);
  };
  const heard = new Set<(change?: { undone?: boolean }) => void>();
  const mocks = {
    onAfterAgentMutation: (listener: (change?: { undone?: boolean }) => void) => { heard.add(listener); return () => heard.delete(listener); },
    getRawPluginState: jest.fn(async () => live),
    adoptSceneTracks: jest.fn(async () => {}),
    getPluginTracks: jest.fn(async () => [{ id: TRACK, dbId: 'db-fixture', name: 'Generated synth' }]),
    getTrackInfo: jest.fn(async () => ({ muted: false, soloed: false, volume: 0.75, pan: 0, hasMidi: true })),
    getAllSceneData: jest.fn(async () => ({ [KEY]: history })),
    setSceneData: jest.fn(async (_scene: string, key: string, value: unknown) => {
      if (key === KEY) history = JSON.parse(JSON.stringify(value)) as TrackSoundHistory;
    }),
    getProjectId: () => 'core:generated-fixture',
    getTrackPlugins: jest.fn(async () => [{ index: 0, role: 'instrument', instrumentId: CLASS, type: 'VST3' }]),
    setRawPluginState: jest.fn(async (_track: string, _index: number, state: string) => {
      if (freeze.frozen) throw new Error('Synthetic host is still frozen');
      live = state;
    }),
    setPluginState: jest.fn(async () => { throw new Error('Wrong setter for generated raw state'); }),
    listImportableTracks: jest.fn(async () => [{
      sceneId: 'donors', sceneName: 'Donors', tracks: donorNames.map((name, i) => ({
        trackId: `source-${i}`, dbId: String(i), name, importable: true,
      })),
    }]),
    getTrackSound: jest.fn(async (id: string) => presets[Number(id)]),
    getTrackFreezeState: jest.fn(async () => freeze),
    freezeTrack: jest.fn(async () => {
      frozenPcm = livePcm();
      freeze = { ...LIVE, frozen: true, freezeId: 'fixture-freeze' };
      return freeze;
    }),
    unfreezeTrack: jest.fn(async () => {
      freeze = LIVE;
      frozenPcm = undefined;
      return freeze;
    }),
    onTrackStateChange: () => () => {},
    onEngineReady: () => () => {},
    isAnySoloActive: async () => false,
    showToast: jest.fn(),
  };
  const host = mocks as unknown as PluginHost;
  const adapter = {
    identity: { logTag: 'fixture', familyKey: 'synth', maxTracks: 4 },
    features: {},
    sound: createSurgeSoundAdapter(host),
    shuffle: {},
  } as unknown as GeneratorPanelAdapter;

  function Drawer({ initialTab }: { initialTab: DrawerTab }) {
    const [tab, setTab] = React.useState<DrawerTab>(initialTab);
    const core = useGeneratorPanelCore({ ui: { host, activeSceneId: 'scene', isConnected: true, isAuthenticated: true }, adapter });
    const track = core.tracks[0];
    if (!track) return null;
    const current = core.soundHistory.list(track.handle.id);
    return <TrackDrawer
      activeTab={tab} onTabChange={setTab} trackId={track.handle.id} externalFxHost={host}
      onImportPick={(selection) => core.handleSoundImportPickFor(track, selection)}
      importSoundLabel="Import Preset" soundHistory={current.entries} soundHistoryCursor={current.cursor}
      onRestoreSound={(index) => core.handleRestoreSound(track.handle.id, index)} retryCurrentSound
    />;
  }
  return {
    Drawer, mocks,
    /** Something else than the panel gave the track this sound. */
    changed: (state: string, undone: boolean) => { live = state; heard.forEach((listener) => listener({ undone })); },
    output: () => fingerprint(frozenPcm ?? livePcm()), liveState: () => live,
    snapshot: () => {
      if (!history) throw new Error('The panel did not persist a History snapshot');
      return { history: JSON.parse(JSON.stringify(history)) as TrackSoundHistory, live };
    },
  };
}

async function tab(name: string) {
  fireEvent.click(await screen.findByTestId(`sdk-drawer-tab-${name}`));
}
async function entry(label: string) {
  return within(await screen.findByTestId('sdk-history-list')).getByTitle(`Restore: ${label}`);
}
async function recall(scene: ReturnType<typeof lane>, index: number, pcm: string) {
  const { label, state } = presets[index];
  fireEvent.click(await entry(label));
  await waitFor(async () => {
    expect((await entry(label)).getAttribute('aria-current')).toBe('true');
    expect(scene.liveState()).toBe(state);
    expect(scene.output()).toBe(pcm);
  });
}

it('imports A/B, freezes and thaws B, then recalls both raw states before and after a fresh reopen', async () => {
  const first = lane();
  const view = render(<first.Drawer initialTab="import" />);
  fireEvent.click(await screen.findByTestId('sdk-drawer-import-scene'));
  const donors = await screen.findAllByTestId('sdk-drawer-import-track');
  for (const [index, donor] of donors.entries()) {
    fireEvent.click(donor);
    await waitFor(() => {
      expect(first.snapshot().history.cursor).toBe(index);
      expect(first.liveState()).toBe(presets[index].state);
      expect(first.output()).toBe(index === 0 ? PCM_A : PCM_B);
    });
  }
  expect(PCM_A).not.toBe(PCM_B);
  await tab('freeze');
  fireEvent.click(await screen.findByTestId('sdk-freeze-primary'));
  await screen.findByText(/Frozen — playing the rendered stem/);
  expect(first.output()).toBe(PCM_B);
  fireEvent.click(screen.getByTestId('sdk-freeze-primary'));
  await screen.findByText(/Live — playing through/);
  expect(first.mocks.freezeTrack.mock.calls).toEqual([[TRACK]]);
  expect(first.mocks.unfreezeTrack.mock.calls).toEqual([[TRACK]]);
  expect(first.output()).toBe(PCM_B);
  expect(first.mocks.setRawPluginState).toHaveBeenCalledTimes(2);
  await tab('history');
  await recall(first, 0, PCM_A);
  await recall(first, 1, PCM_B);

  const saved = first.snapshot();
  view.unmount();
  const reopened = lane(saved);
  render(<reopened.Drawer initialTab="history" />);
  expect((await entry('Preset B')).getAttribute('aria-current')).toBe('true');
  expect(reopened.output()).toBe(PCM_B);
  expect(reopened.mocks.setRawPluginState).not.toHaveBeenCalled();
  await recall(reopened, 0, PCM_A);
  await recall(reopened, 1, PCM_B);
  expect(reopened.mocks.setRawPluginState.mock.calls).toEqual(presets.map(({ state }) => [TRACK, 0, state]));
  expect(reopened.mocks.setPluginState).not.toHaveBeenCalled();
});

it('opens a ported, already-unfrozen track and refuses both opaque raw rows without moving its cursor or sound', async () => {
  const saved = {
    history: { cursor: 1, entries: presets.map(({ label, state, stateType }) => ({ label, descriptor: { state, stateType } })) },
    live: presets[1].state,
  };
  const imported = lane(saved);
  render(<imported.Drawer initialTab="history" />);
  for (const { label } of presets) {
    fireEvent.click(await entry(label));
    await waitFor(() => expect(imported.mocks.showToast).toHaveBeenCalledTimes(label === 'Preset A' ? 1 : 2));
    expect(imported.mocks.showToast).toHaveBeenLastCalledWith(
      'error', 'Preset restore failed', 'The saved preset does not identify a compatible instrument.',
    );
    expect((await entry('Preset B')).getAttribute('aria-current')).toBe('true');
    expect(imported.snapshot()).toEqual(saved);
    expect(imported.output()).toBe(PCM_B);
  }
  expect(imported.mocks.getTrackFreezeState).toHaveBeenCalledWith(TRACK);
  expect(imported.mocks.freezeTrack).not.toHaveBeenCalled();
  expect(imported.mocks.unfreezeTrack).not.toHaveBeenCalled();
  expect(imported.mocks.setRawPluginState).not.toHaveBeenCalled();
  expect(imported.mocks.setPluginState).not.toHaveBeenCalled();
  expect(imported.mocks.setSceneData).not.toHaveBeenCalled();
});

it('names the sound that Undo and Redo gave the track, and reads no sound after any other change', async () => {
  const descriptors = presets.map(({ label, state, stateType, instrumentId }) => ({ label, descriptor: { state, stateType, instrumentId } }));
  const scene = lane({ history: { cursor: 1, entries: descriptors }, live: presets[1].state });
  render(<scene.Drawer initialTab="history" />);
  expect((await entry('Preset B')).getAttribute('aria-current')).toBe('true');
  for (const index of [0, 1]) {
    scene.changed(presets[index].state, true);
    await waitFor(async () => expect((await entry(presets[index].label)).getAttribute('aria-current')).toBe('true'), { timeout: 3000 });
    expect(scene.snapshot().history).toEqual({ cursor: index, entries: descriptors });
  }
  const reads = scene.mocks.getRawPluginState.mock.calls.length, loads = scene.mocks.getAllSceneData.mock.calls.length;
  scene.changed(presets[1].state, false);
  await waitFor(() => expect(scene.mocks.getAllSceneData.mock.calls.length).toBeGreaterThan(loads), { timeout: 3000 });
  // A sound that is not in the list leaves the list alone.
  scene.changed(floats(0.1).toString('base64'), true);
  await waitFor(() => expect(scene.mocks.getRawPluginState.mock.calls.length).toBe(reads + 1), { timeout: 3000 });
  expect(scene.snapshot().history.cursor).toBe(1);
  expect(scene.mocks.setRawPluginState).not.toHaveBeenCalled();
});
