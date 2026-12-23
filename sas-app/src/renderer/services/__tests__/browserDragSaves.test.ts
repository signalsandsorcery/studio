/** @jest-environment jsdom */
/** A fader being dragged on Web: the whole song is stored at the first step, then at most every half second, and nothing is lost. */
import { STORAGE_FULL } from '../browserStoredRecords';
import { loadBrowserShim } from './loadBrowserShim';

const PLUGIN = '@signalsandsorcery/synth-generator';
interface Api {
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene?: string | null): Promise<unknown> };
  undo: { undo(): Promise<{ ok: boolean }> };
}
const songKey = (): string => Object.keys(localStorage).find((key) => key.endsWith('sas-web-plugin-state-v1')) ?? '';
type Stored = { tracks: { id: string; volume: number; muted: boolean }[] };
const stored = (id: string) => (JSON.parse(localStorage.getItem(songKey()) ?? '{"tracks":[]}') as Stored).tracks.find((t) => t.id === id);
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('dragging a fader on Web', () => {
  let api: Api;
  let id: string;
  let writes: number;
  let full: boolean;
  let spy: jest.SpyInstance;
  const drag = async (...values: number[]): Promise<void> => {
    for (const value of values) await api.pluginHost.invoke(PLUGIN, 'setTrackVolume', [id, value]);
  };
  const shown = async (): Promise<number> => ((await api.pluginHost.invoke(PLUGIN, 'getTrackInfo', [id])) as { volume: number }).volume;

  beforeEach(async () => {
    api = loadBrowserShim<Api>();
    id = ((await api.pluginHost.invoke(PLUGIN, 'createTrack', [{ name: 'Lead' }])) as { id: string }).id;
    const song = songKey();
    const set = Storage.prototype.setItem;
    writes = 0;
    full = false;
    spy = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === song) {
        if (full) throw new DOMException('full', 'QuotaExceededError');
        writes += 1;
      }
      set.call(this, key, value);
    });
    await pause(550); // the store may outlive a load: its last step is over
  });
  afterEach(() => spy.mockRestore());

  it('stores the first step at once and the last one within half a second, not each', async () => {
    await drag(0.7, 0.6, 0.5, 0.4, 0.3);
    expect(writes).toBe(1);
    expect(stored(id)?.volume).toBe(0.7);
    expect(await shown()).toBe(0.3);
    await pause(650);
    expect(writes).toBe(2);
    expect(stored(id)?.volume).toBe(0.3);
  });

  it('stores the last step when the page goes', async () => {
    await drag(0.7, 0.2);
    window.dispatchEvent(new Event('pagehide'));
    expect(stored(id)?.volume).toBe(0.2);
    await pause(600);
    expect(writes).toBe(2);
  });

  it('stores it before the next edit, whose refusal then leaves the fader where it is', async () => {
    await drag(0.7, 0.2);
    await api.pluginHost.invoke(PLUGIN, 'setTrackMute', [id, true]);
    expect(stored(id)).toMatchObject({ volume: 0.2, muted: true });
    expect(await api.undo.undo()).toMatchObject({ ok: true });
    expect(stored(id)).toMatchObject({ volume: 0.2, muted: false });
  });

  it('writes nothing over a change of another tab', async () => {
    await drag(0.7, 0.2);
    const revision = Object.keys(localStorage).find((key) => key.endsWith('sas-browser-writer-revision')) ?? '';
    localStorage.setItem(revision, 'another tab');
    window.dispatchEvent(new Event('pagehide'));
    await pause(650);
    expect(writes).toBe(1);
    expect(localStorage.getItem(revision)).toBe('another tab');
  });

  it('goes back to what is stored, and says so, when the storage refuses the last step', async () => {
    const said: unknown[] = [];
    const listen = (event: Event): void => { said.push((event as CustomEvent<{ message: string }>).detail.message); };
    window.addEventListener('sas:plugin-toast', listen);
    await drag(0.7, 0.2);
    full = true;
    await pause(650);
    window.removeEventListener('sas:plugin-toast', listen);
    expect(said).toEqual([STORAGE_FULL]);
    expect(await shown()).toBe(0.7);
    // The next step asks the storage at once.
    await expect(drag(0.1)).rejects.toThrow(STORAGE_FULL);
  });
});
