/** @jest-environment jsdom */
/** A fader or a track effect's knob being dragged on Web: the whole song is stored at the first step, then at most every half second, and nothing is lost. */
import { openFxEditor, showFxEditor } from '../browserFxEditor';
import { STORAGE_FULL } from '../browserStoredRecords';
import { loadBrowserShim } from './loadBrowserShim';

const PLUGIN = '@signalsandsorcery/synth-generator';
interface Api {
  pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene?: string | null): Promise<unknown> };
  undo: { undo(): Promise<{ ok: boolean }> };
}
const songKey = (): string => Object.keys(localStorage).find((key) => key.endsWith('sas-web-plugin-state-v1')) ?? '';
type Stored = { tracks: { id: string; volume: number; muted: boolean; meta?: { fx?: { params: { mix?: number } }[] } }[]; kv: Record<string, unknown> };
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

  describe('the knob of a track\'s effect', () => {
    const turn = async (...values: number[]): Promise<boolean[]> => {
      const saved: boolean[] = [];
      for (const value of values) saved.push(await openFxEditor()!.set('mix', value, 'plan:page-one'));
      return saved;
    };
    const mix = (): number | undefined => stored(id)?.meta?.fx?.[0]?.params.mix;
    const held = (): number | undefined => openFxEditor()?.read()?.params.mix;
    let first: number | undefined;

    beforeEach(async () => {
      await api.pluginHost.invoke(PLUGIN, 'writeMidiClip', [id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 }] }]);
      await api.pluginHost.invoke(PLUGIN, 'loadTrackExternalFx', [id, 'web-reverb']);
      await api.pluginHost.invoke(PLUGIN, 'showTrackExternalFxEditor', [id, 0]);
      first = mix();
      await pause(550);
      writes = 0;
    });
    afterEach(() => showFxEditor(null));

    it('is stored as a fader is, and all of its turns are one Undo step', async () => {
      const notes = (JSON.parse(localStorage.getItem(songKey()) ?? '') as Stored).kv;
      expect(await turn(0.7, 0.6, 0.5, 0.4)).toEqual([true, true, true, true]);
      expect([writes, mix(), held()]).toEqual([1, 0.7, 0.4]);
      await pause(650);
      expect([writes, mix()]).toEqual([2, 0.4]);
      expect((JSON.parse(localStorage.getItem(songKey()) ?? '') as Stored).kv).toEqual(notes);
      expect(await api.undo.undo()).toMatchObject({ ok: true });
      expect([mix(), held()]).toEqual([first, first]);
    });

    it('is refused, and changes nothing, once another tab has saved', async () => {
      const song = localStorage.getItem(songKey());
      const revision = Object.keys(localStorage).find((key) => key.endsWith('sas-browser-writer-revision')) ?? '';
      localStorage.setItem(revision, 'another tab');
      expect(await turn(0.9)).toEqual([false]);
      expect(held()).toBe(first);
      await pause(650);
      expect(localStorage.getItem(songKey())).toBe(song);
      expect(localStorage.getItem(revision)).toBe('another tab');
    });

    it('goes back to what is stored when the storage refuses the last turn, and its open controls are told', async () => {
      const shownNow: unknown[] = [];
      const listen = (): void => { shownNow.push(held()); };
      await turn(0.7, 0.2);
      window.addEventListener('edit:undo-changed', listen);
      full = true;
      await pause(650);
      window.removeEventListener('edit:undo-changed', listen);
      expect(shownNow).toEqual([0.7]);
      expect(mix()).toBe(0.7);
    });
  });
});
