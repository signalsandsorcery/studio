/** Undo puts back what was there when an edit's turn came, not what the page held when it was asked for. */
import { loadBrowserShim } from './loadBrowserShim';

const SYNTH = '@signalsandsorcery/synth-generator';
type Api = {
  pluginHost: { invoke<T>(plugin: string, method: string, args?: unknown[], scene?: string): Promise<T> };
  projectBinding: { getCurrentProject(): Promise<{ project: { active_scene_id: string } }> };
  undo: { undo(): Promise<unknown> };
};
type Row = { id: string; name: string; volume: number };

describe('two edits asked for at the same moment', () => {
  let api: Api;
  let scene: string;
  let id: string;
  const call = <T>(method: string, ...args: unknown[]): Promise<T> => api.pluginHost.invoke<T>(SYNTH, method, args, scene);
  const write = (pitch: number): Promise<unknown> => call('writeMidiClip', id, { notes: [{ pitch, velocity: 90, startBeat: 0, durationBeats: 1 }] });
  const pitches = async (): Promise<number[]> => (await call<{ notes: { pitch: number }[] }>('readMidiNotes', id)).notes.map((n) => n.pitch);
  const row = async (): Promise<Row | undefined> => (await call<Row[]>('getSceneTracks', scene)).find((t) => t.id === id);

  // As a browser gives its locks: those of one name after the other, and never at once.
  const lines = new Map<string, Promise<unknown>>();
  const request = (name: string, ...rest: unknown[]): Promise<unknown> => {
    const work = rest.at(-1) as () => unknown;
    const mine = (lines.get(name) ?? Promise.resolve()).then(() => new Promise((next) => setTimeout(next, 0))).then(work);
    lines.set(name, mine.catch(() => undefined));
    return mine;
  };
  beforeAll(() => { Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true }); });
  afterAll(() => { Reflect.deleteProperty(navigator, 'locks'); });

  beforeEach(async () => {
    api = loadBrowserShim<Api>();
    scene = (await api.projectBinding.getCurrentProject()).project.active_scene_id;
    id = (await call<Row>('createTrack', { name: 'Lead', role: 'lead' })).id;
    await write(60);
  });

  it('a deleted track comes back with the notes written just before', async () => {
    await Promise.all([write(72), call('deleteTrack', id)]);
    expect(await row()).toBeUndefined();
    await api.undo.undo();
    expect(await pitches()).toEqual([72]);
  });

  it('the Undo of a new name keeps the notes written just before', async () => {
    await Promise.all([write(72), call('setTrackName', id, 'Solo')]);
    expect((await row())?.name).toBe('Solo');
    await api.undo.undo();
    expect((await row())?.name).toBe('Lead');
    expect(await pitches()).toEqual([72]);
  });

  it('the Undo of a fader keeps the level set just before', async () => {
    await call('setTrackVolume', id, 0.9);
    await Promise.all([write(72), call('setTrackMute', id, true)]);
    await api.undo.undo();
    expect((await row())?.volume).toBe(0.9);
    expect(await pitches()).toEqual([72]);
  });
});
