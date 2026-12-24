/** Stop on the transition board: the request is cut off, what was made for it is taken out, and nothing is told as a fault. */
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { TransitionDesigner, useGenerationStops, useTransitionOps } from '@signalsandsorcery/plugin-sdk';
import type { PluginHost, SceneFamilyTrack } from '@signalsandsorcery/plugin-sdk';

type Asked = { signal: AbortSignal; trackId?: string };
/** A service that thinks until it is stopped. */
function thinking(): { asked: Asked[]; generateWithLLM: jest.Mock } {
  const asked: Asked[] = [];
  return {
    asked,
    generateWithLLM: jest.fn((_request: unknown, options: Asked) => new Promise((_, reject) => {
      asked.push(options);
      options.signal.addEventListener('abort', () => reject(Object.assign(Error('Generating was stopped.'), { code: 'CANCELLED' })));
    })),
  };
}
const family = (prefix: string, count: number): SceneFamilyTrack[] =>
  Array.from({ length: count }, (_, i) => ({ dbId: `${prefix}${i}`, name: `${prefix}${i}`, role: 'bass' })) as SceneFamilyTrack[];

async function board(rows: number, canStop = true): Promise<{ asked: Asked[]; ended: jest.Mock }> {
  const { asked, generateWithLLM } = thinking();
  const host = {
    generateWithLLM, listSceneFamilyTracks: async (id: string) => family(id, rows), getSceneName: async () => null,
    getSceneData: async () => null, setSceneData: async () => undefined,
  } as unknown as PluginHost;
  const ended = jest.fn();
  const make = async (_from: unknown, _to: unknown, runHost: PluginHost): Promise<void> => {
    try { await runHost.generateWithLLM({ system: '', user: '' }); } finally { ended(); }
  };
  render(<TransitionDesigner host={host} fromSceneId="a" toSceneId="b" transitionSceneId="t" canStop={canStop} onCreateCrossfade={make} onCreateFade={async () => undefined} />);
  await waitFor(() => expect(screen.getByTestId('transition-designer-create-0')).toBeTruthy());
  return { asked, ended };
}

it('stops the row it stands on, and no other; the row can be made again', async () => {
  const { asked } = await board(2);
  fireEvent.click(screen.getByTestId('transition-designer-create-0'));
  fireEvent.click(screen.getByTestId('transition-designer-create-1'));
  await waitFor(() => expect(asked).toHaveLength(2));
  expect(asked[0].trackId).toBeUndefined(); // there is no track yet
  fireEvent.click(screen.getAllByTestId('sdk-stop-generating')[0]);
  await waitFor(() => expect(screen.getByTestId('transition-designer-create-0')).toBeTruthy());
  expect(asked.map(({ signal }) => signal.aborted)).toEqual([true, false]);
  expect(screen.queryByTestId('transition-designer-row-error-0')).toBeNull();
  expect(screen.getAllByTestId('sdk-stop-generating')).toHaveLength(1);
});

it('"Stop all" ends those that are made, and those that wait are not begun', async () => {
  const { asked, ended } = await board(7);
  fireEvent.click(screen.getByTestId('transition-designer-create-all'));
  await waitFor(() => expect(asked).toHaveLength(5));
  fireEvent.click(screen.getByTestId('transition-designer-stop-all'));
  await waitFor(() => expect(ended).toHaveBeenCalledTimes(5));
  await waitFor(() => expect(screen.queryByTestId('transition-designer-creating-count')).toBeNull());
  expect(asked).toHaveLength(5);
});

it('is not there on a board that asks nobody', async () => {
  const { asked } = await board(1, false);
  fireEvent.click(screen.getByTestId('transition-designer-create-0'));
  await waitFor(() => expect(asked).toHaveLength(1));
  expect(screen.queryByTestId('sdk-stop-generating')).toBeNull();
});

describe('what a panel makes for a row', () => {
  const o = { dbId: 'o', name: 'From', role: 'bass' };
  const t = { dbId: 't', name: 'To', role: 'bass' };
  function panel(over: Record<string, unknown>) {
    let made = 0;
    const host = {
      createTrack: jest.fn(async () => { made += 1; return { id: `n${made}`, dbId: `db${made}`, name: '' }; }),
      getMusicalContext: async () => ({ bars: 4, bpm: 120, timeSignature: '4/4', key: 'C', mode: 'minor', chords: [] }),
      getValidRoles: () => [], postProcessMidi: async (notes: unknown) => notes, setTrackRole: async () => undefined, setTrackVolume: async () => undefined,
      setSceneData: async () => undefined, showToast: jest.fn(), writeMidiClip: jest.fn(async () => undefined), deleteTrack: jest.fn(async () => undefined),
      ...over,
    };
    const adapter = {
      identity: { maxTracks: 16, trackNamePrefix: 'x' }, buildSystemPrompt: () => '', createTrackOptions: () => ({}),
      parseNotesResponse: () => ({ notes: [{ pitch: 40, startBeat: 0, durationBeats: 1, velocity: 100 }] }), sound: { acceptedSnapshotKind: 'none', copySnapshot: async () => '' },
    };
    const { result } = renderHook(() => {
      const plugin = host as unknown as PluginHost;
      return {
        stops: useGenerationStops(plugin),
        ops: useTransitionOps({
          host: plugin, adapter, activeSceneId: 's', isConnected: true, isAuthenticated: true, sceneContext: {}, tracks: [], setTracks: () => undefined,
          loadTracks: async () => undefined, setCrossfadePairsMeta: () => undefined, setFadesMeta: () => undefined, resolvedCrossfadePairs: [], resolvedFades: [],
        } as never),
      };
    });
    return { host, result };
  }

  it('is cut off while it is asked for: nothing is added', async () => {
    const service = thinking();
    const { host, result } = panel(service);
    for (const make of [(by: PluginHost) => result.current.ops.handleCreateCrossfade(o, t, by), (by: PluginHost) => result.current.ops.handleCreateFade(o, 'out', 'volume', by)]) {
      service.asked.length = 0;
      const run = result.current.stops.begin('row', 'panel');
      let failed: unknown;
      await act(async () => {
        const making = make(run.host).catch((error: unknown) => { failed = error; });
        await waitFor(() => expect(service.asked).toHaveLength(1));
        result.current.stops.stop('row');
        await making;
      });
      expect(run.wasStopped(failed)).toBe(true);
      expect(service.asked[0].signal.aborted).toBe(true);
    }
    expect(host.createTrack).not.toHaveBeenCalled();
  });

  it('is taken out again when it is stopped between its two tracks, and goes on to its end once it has notes', async () => {
    const generateWithLLM = async () => ({ content: '' });
    const { host, result } = panel({ generateWithLLM });
    const { stops, ops } = result.current;
    const run = stops.begin('row', 'panel');
    host.createTrack.mockImplementationOnce(async () => { stops.stop('row'); return { id: 'half', dbId: 'half', name: '' }; });
    await act(async () => { await expect(ops.handleCreateCrossfade(o, t, run.host)).rejects.toThrow('stopped'); });
    expect(host.deleteTrack.mock.calls).toEqual([['half']]);
    expect(host.writeMidiClip).not.toHaveBeenCalled();

    const second = stops.begin('row', 'panel');
    host.writeMidiClip.mockImplementationOnce(async () => { stops.stop('row'); });
    await act(async () => { await ops.handleCreateCrossfade(o, t, second.host); });
    expect(host.writeMidiClip).toHaveBeenCalledTimes(2);
    expect(host.showToast).toHaveBeenCalledWith('success', 'Crossfade created', expect.any(String));
    expect([second.wasStopped(Error()), second.stopAsked()]).toEqual([false, true]);
  });
});
