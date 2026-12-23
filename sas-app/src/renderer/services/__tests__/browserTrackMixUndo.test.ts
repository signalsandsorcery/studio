/** A track's volume, pan, mute and solo are Undo steps on Web, as on Desktop. */
import { loadBrowserShim } from './loadBrowserShim';

const PLUGIN = '@signalsandsorcery/synth-generator';
type Mix = { volume: number; pan: number; muted: boolean; soloed: boolean };
type Step = { ok: boolean; label?: string };
interface Api {
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene?: string | null, step?: string): Promise<unknown> };
  undo: { undo(): Promise<Step>; redo(): Promise<Step>; canUndo(): Promise<boolean> };
}

describe('a track mix edit on Web', () => {
  let api: Api;
  let id: string;
  const call = (method: string, value: unknown, step?: string) => api.pluginHost.invoke(PLUGIN, method, [id, value], null, step);
  const mix = async (): Promise<Mix> => {
    const { volume, pan, muted, soloed } = (await api.pluginHost.invoke(PLUGIN, 'getTrackInfo', [id])) as Mix;
    return { volume, pan, muted, soloed };
  };

  beforeEach(async () => {
    api = loadBrowserShim<Api>();
    id = ((await api.pluginHost.invoke(PLUGIN, 'createTrack', [{ name: 'Lead' }])) as { id: string }).id;
  });

  it.each([
    ['setTrackVolume', 0.3, 'Change track volume', { volume: 0.3 }],
    ['setTrackPan', -0.5, 'Change track pan', { pan: -0.5 }],
    ['setTrackMute', true, 'Mute track', { muted: true }],
    ['setTrackSolo', true, 'Solo track', { soloed: true }],
  ])('%s is undone and redone, by name', async (method, value, label, changed) => {
    const before = await mix();
    await call(method, value);
    expect(await mix()).toEqual({ ...before, ...changed });
    expect(await api.undo.undo()).toMatchObject({ ok: true, label });
    expect(await mix()).toEqual(before);
    expect(await api.undo.redo()).toMatchObject({ ok: true, label });
    expect(await mix()).toEqual({ ...before, ...changed });
  });

  it('one press of a slider is one step however long it rests, and the edit before it stays', async () => {
    const now = jest.spyOn(Date, 'now');
    const start = Date.now();
    const { volume } = await mix();
    await call('setTrackMute', true);
    const press = 'plan:page-00000000-0000-4000-8000-000000000001';
    for (const [i, v] of [0.7, 0.5, 0.2].entries()) {
      now.mockReturnValue(start + i * 60_000);
      await call('setTrackVolume', v, press);
    }
    now.mockRestore();
    await api.undo.undo();
    expect(await mix()).toMatchObject({ volume, muted: true });
    await api.undo.redo();
    expect((await mix()).volume).toBe(0.2);
  });

  it('quick moves without a press join; slow ones, another control and an edit in between do not', async () => {
    const now = jest.spyOn(Date, 'now');
    const start = Date.now();
    const at = (ms: number): void => void now.mockReturnValue(start + ms);
    at(0); await call('setTrackVolume', 0.6);
    at(300); await call('setTrackVolume', 0.5);
    at(5000); await call('setTrackVolume', 0.4);
    at(5100); await call('setTrackPan', 0.3);
    at(5200); await call('setTrackVolume', 0.1);
    now.mockRestore();
    const seen: Array<[number, number]> = [];
    for (let i = 0; i < 4; i += 1) {
      await api.undo.undo();
      const { volume, pan } = await mix();
      seen.push([volume, pan]);
    }
    expect(seen).toEqual([[0.4, 0.3], [0.4, 0], [0.5, 0], [0.75, 0]]);
  });

  it('a value it already has, or a press that ends where it began, is no step', async () => {
    const { volume } = await mix();
    const press = 'plan:page-00000000-0000-4000-8000-000000000002';
    await call('setTrackVolume', volume);
    await call('setTrackVolume', 0.2, press);
    await call('setTrackVolume', volume, press);
    expect(await api.undo.undo()).toMatchObject({ label: 'Add track' });
  });

  it('gives back the one value only: a sound set in between is not lost', async () => {
    await call('setTrackVolume', 0.2);
    await api.pluginHost.invoke(PLUGIN, 'setSceneData', ['scene-1', `track:${id}:prompt`, 'warm']);
    await api.undo.undo();
    expect(await api.pluginHost.invoke(PLUGIN, 'getSceneData', ['scene-1', `track:${id}:prompt`])).toBe('warm');
    expect((await mix()).volume).toBe(0.75);
  });
});
