/** @jest-environment jsdom */
import { dropNotesForRoom, holdLateEdit, keepLateEdits, pageIsLeaving, redoLateEdits, songIsStored, watchPageLeaving, type SongNow } from '../browserLateWrites';

interface Track { id: string; pluginId: string; name: string; volume: number }
let bpm = 120;
let tracks: Track[] = [];
let kept: Record<string, unknown> = {};
const song = {
  projectId: () => 'p',
  state: () => ({ projectId: 'p', bpm, activeSceneId: 's', scenes: { s: { name: 'Scene 1' } }, updatedAt: '' }),
  plugins: {
    get: (plugin: string, key: string) => kept[`${plugin}:${key}`],
    listSceneTracks: () => tracks,
    getTrackInfo: (_plugin: string, id: string) => tracks.find((t) => t.id === id) ?? null,
    captureTrack: (_plugin: string, id: string) => tracks.find((t) => t.id === id) ?? null,
    hasWaitingSteps: () => false,
    setOnStored: () => undefined,
  },
} as unknown as SongNow;

const panel = (method: string, ...args: unknown[]): [string, unknown[]] => ['pluginHost.invoke', ['synth', method, args, 's']];
const words = (value: string): [string, unknown[]] => panel('setSceneData', 's', 'k', value);
const held: Array<(made: boolean) => void> = [];
const hold = ([path, args]: [string, unknown[]]): ((made: boolean) => void) => {
  held.push(holdLateEdit(song, path, args));
  return held.at(-1)!;
};
const leave = (): void => { window.dispatchEvent(new Event('pagehide')); };
/** The calls the next page makes. */
const redo = async (run: (path: string, args: unknown[]) => Promise<unknown> = async () => undefined): Promise<unknown[]> => {
  const made: unknown[] = [];
  await redoLateEdits(song, async (path, args) => {
    made.push(path === 'pluginHost.invoke' ? [args[1], ...(args[2] as unknown[])] : [path, ...args]);
    await run(path, args);
  }, undefined, 'the next page');
  return made;
};
/** The notes are another page's now. */
const fromAnotherPage = (page?: string): void => {
  for (const key of Object.keys(localStorage)) localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)!), page }));
};

watchPageLeaving();

describe('browserLateWrites', () => {
  beforeEach(() => {
    window.dispatchEvent(new Event('pageshow'));
    dropNotesForRoom();
    localStorage.clear();
    bpm = 120;
    tracks = [{ id: 't', pluginId: 'synth', name: 'Lead', volume: 0 }];
    kept = { 'synth:k': 'warm' };
  });
  afterEach(() => { for (const done of held.splice(0)) done(true); });

  it('notes an edit when it is asked for, until it is made or refused, and nothing that is no edit of the song', () => {
    for (const made of [true, false]) {
      const done = hold(words('x'));
      expect(localStorage).toHaveLength(1);
      done(made);
      expect(localStorage).toHaveLength(0);
    }
    hold(panel('auditionNote', 't', 60));
    hold(['deck.play', []]);
    expect(localStorage).toHaveLength(0);
  });

  it('keeps the note of a write that was broken off because the page goes', async () => {
    const [broken, landed] = [hold(words('warm pad')), hold(['projectBinding.saveTempo', ['p', 90]])];
    leave();
    broken(false);
    landed(true);
    expect(await redo()).toEqual([['setSceneData', 's', 'k', 'warm pad']]);
  });

  it('takes an answer that says no while the page goes for a write that was broken off', async () => {
    const api = { projectBinding: { saveTempo: async (_id: string, _to: number) => ({ success: false, error: 'AbortError' }) } };
    keepLateEdits(api, song);
    await api.projectBinding.saveTempo('p', 90);
    expect(localStorage).toHaveLength(0);
    leave();
    await api.projectBinding.saveTempo('p', 90);
    expect(await redo()).toEqual([['projectBinding.saveTempo', 'p', 90]]);
  });

  describe('beside another page', () => {
    const locks = (held: string[]) => { Object.defineProperty(navigator, 'locks', { configurable: true, value: { query: async () => ({ held: held.map((page) => ({ name: `${Object.keys(localStorage)[0]?.replace(/:[^:]*$/, '')}:page:${page}` })) }) } }); };
    afterEach(() => { Reflect.deleteProperty(navigator, 'locks'); jest.useRealTimers(); });

    it('leaves its edit to it while it is open, and makes it once it is closed', async () => {
      hold(words('warm pad'));
      fromAnotherPage('b');
      const open = ['b'];
      locks(open);
      const made = redo();
      await new Promise((next) => { setTimeout(next, 120); });
      expect(await Promise.race([made, 'still waiting'])).toBe('still waiting');
      open.length = 0;
      expect(await made).toEqual([['setSceneData', 's', 'k', 'warm pad']]);
    });

    it('does not wait for ever for one that is stuck, and does not make its edit', async () => {
      hold(words('warm pad'));
      fromAnotherPage('b');
      locks(['b']);
      jest.useFakeTimers();
      const made = redo();
      await jest.advanceTimersByTimeAsync(5100);
      expect(await made).toEqual([]);
      expect(localStorage).toHaveLength(1);
    });
  });

  it('does not make an edit of its own twice when it was asked for at its start', async () => {
    hold(words('left behind'));
    fromAnotherPage();
    const made: unknown[] = [];
    const api = { pluginHost: { invoke: async (...args: unknown[]) => { made.push((args[2] as unknown[])[2]); } } };
    keepLateEdits(api, song);
    await api.pluginHost.invoke('synth', 'setSceneData', ['s', 'other', 'asked now'], 's');
    expect(made).toEqual(['left behind', 'asked now']);
    expect(localStorage).toHaveLength(0);
  });

  describe('an edit that a panel asks for a moment later', () => {
    const api = () => {
      const made: unknown[] = [];
      const page = { pluginHost: { invoke: async (...args: unknown[]) => { made.push((args[2] as unknown[])[2]); } }, noteEdit: undefined as unknown as (path: string, args: unknown[]) => () => void };
      keepLateEdits(page, song);
      return { made, page };
    };

    it('is noted with each change, once for each thing, and made by the next page', async () => {
      const { page } = api();
      for (const value of ['w', 'wa', 'warm']) page.noteEdit(...words(value));
      const other = page.noteEdit(...panel('writeMidiClip', 't', { notes: [1] }));
      expect(localStorage).toHaveLength(2);
      other();
      expect(await redo()).toEqual([['setSceneData', 's', 'k', 'warm']]);
    });

    it('hands its note to the call, which takes it away when it is done', async () => {
      const { made, page } = api();
      const forget = page.noteEdit(...words('warm'));
      const call = page.pluginHost.invoke('synth', 'setSceneData', ['s', 'k', 'warm'], 's');
      expect(localStorage).toHaveLength(1);
      forget();
      expect(localStorage).toHaveLength(1);
      await call;
      expect(localStorage).toHaveLength(0);
      expect(made).toEqual(['warm']);
    });

    it('is gone when it is taken back, but an older one takes no newer note away', () => {
      const { page } = api();
      const [old, last] = [page.noteEdit(...words('a')), page.noteEdit(...words('ab'))];
      old();
      expect(localStorage).toHaveLength(1);
      last();
      expect(localStorage).toHaveLength(0);
    });

    it('does not go over what another tab or an agent wrote since', async () => {
      const { page } = api();
      page.noteEdit(...words('mine'));
      kept['synth:k'] = 'theirs';
      expect(await redo()).toEqual([]);
    });
  });

  it('gives the song the room its notes take', () => {
    hold(words('x'));
    expect([dropNotesForRoom(), localStorage.length, dropNotesForRoom()]).toEqual([true, 0, false]);
  });

  it('makes again what waited when the page was left and what came after, in order, once', async () => {
    hold(words('warm pad'));
    hold(panel('setTrackVolume', 't', -6));
    leave();
    hold(['projectBinding.saveTempo', ['p', 90]]);
    expect(await redo()).toEqual([['setSceneData', 's', 'k', 'warm pad'], ['setTrackVolume', 't', -6], ['projectBinding.saveTempo', 'p', 90]]);
    expect(await redo()).toEqual([]);
  });

  it('forgets the note when the edit was done or refused, and what waited behind it then follows it', async () => {
    const first = hold(words('one'));
    hold(words('two'));
    leave();
    kept['synth:k'] = 'one';
    first(true);
    expect(await redo()).toEqual([['setSceneData', 's', 'k', 'two']]);
  });

  it('leaves what somebody else changed since, and makes the rest', async () => {
    leave();
    hold(words('mine'));
    hold(['projectBinding.saveTempo', ['p', 90]]);
    kept['synth:k'] = 'theirs';
    expect(await redo()).toEqual([['projectBinding.saveTempo', 'p', 90]]);
    expect(localStorage).toHaveLength(0);
  });

  it('never brings back a track another page deleted, nor deletes one it edited', async () => {
    leave();
    hold(panel('setTrackVolume', 't', -6));
    hold(panel('writeMidiClip', 't', { notes: [] }));
    hold(panel('deleteTrack', 't'));
    tracks = [{ ...tracks[0], volume: -3 }];
    expect(await redo()).toEqual([['writeMidiClip', 't', { notes: [] }]]);
    hold(panel('setTrackVolume', 't', -6));
    hold(panel('createTrack', { name: 'New' }));
    tracks = [];
    expect(await redo()).toEqual([]);
  });

  it('changes a track and then deletes it, as it was asked', async () => {
    leave();
    hold(panel('setTrackVolume', 't', -6));
    hold(panel('deleteTrack', 't'));
    expect(await redo(async (_path, args) => { if (args[1] === 'setTrackVolume') tracks = [{ ...tracks[0], volume: -6 }]; }))
      .toEqual([['setTrackVolume', 't', -6], ['deleteTrack', 't']]);
  });

  it('tries an edit that fails at two more starts, then gives it up', async () => {
    leave();
    hold(words('x'));
    const fails = async (): Promise<never> => { throw Error('storage is busy'); };
    for (const made of [1, 1, 1, 0]) expect(await redo(fails)).toHaveLength(made);
  });

  it('keeps another project\'s note, drops a damaged one, and reads the note of a page of the version before', async () => {
    leave();
    hold(words('x'));
    const key = Object.keys(localStorage)[0];
    localStorage.setItem(`${key}y`, '{');
    localStorage.setItem(key, JSON.stringify({ projectId: 'q', pluginId: 'synth', sceneId: 's', key: 'k', before: 'warm', value: 'old page' }));
    expect(await redo()).toEqual([]);
    expect(localStorage).toHaveLength(1);
    localStorage.setItem(key, localStorage.getItem(key)!.replace('"q"', '"p"'));
    expect(await redo()).toEqual([['setSceneData', 's', 'k', 'old page']]);
  });

  it('shows the song only after the late edits are in it', async () => {
    leave();
    hold(['projectBinding.saveTempo', ['p', 90]]);
    window.dispatchEvent(new Event('pageshow'));
    fromAnotherPage();
    const api = {
      projectBinding: {
        saveTempo: async (_id: string, to: number) => { await new Promise((done) => setTimeout(done, 5)); bpm = to; },
        getCurrentProject: async () => bpm,
      },
    };
    keepLateEdits(api, song);
    expect(await api.projectBinding.getCurrentProject()).toBe(90);
    expect(localStorage).toHaveLength(0);
  });

  describe('a page that is behind before it has shown the song', () => {
    /** The page's API over these notes: the edits it made, how often it asked to start again, and whether it showed the song. */
    const start = async (isBehind: () => boolean) => {
      const made: unknown[] = [];
      let again = 0;
      let shown = false;
      const api = {
        pluginHost: { invoke: async (...args: unknown[]) => { if (isBehind()) throw new Error('changed in another tab'); made.push(args[1]); } },
        projectBinding: { getCurrentProject: async () => ({}) },
      };
      keepLateEdits(api, song, { isBehind, startAgain: () => { again += 1; } });
      void api.projectBinding.getCurrentProject().then(() => { shown = true; });
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      return { made, again, shown };
    };
    beforeEach(() => { sessionStorage.clear(); hold(words('warm pad')); leave(); fromAnotherPage(); });

    it('keeps the note, shows nothing and starts again, and the next start makes the edit', async () => {
      expect(await start(() => true)).toEqual({ made: [], again: 1, shown: false });
      expect(await start(() => false)).toEqual({ made: ['setSceneData'], again: 0, shown: true });
      expect([localStorage.length, sessionStorage.length]).toEqual([0, 0]);
    });

    it('notices it also when it falls behind while the edit waits', async () => {
      let asked = 0;
      expect(await start(() => (asked += 1) > 1)).toEqual({ made: [], again: 1, shown: false });
      expect(await start(() => false)).toMatchObject({ made: ['setSceneData'] });
    });

    it('does not go on for ever: after three starts it shows what it has, and the note stays', async () => {
      for (let i = 0; i < 3; i += 1) expect(await start(() => true)).toMatchObject({ again: 1, shown: false });
      expect(await start(() => true)).toEqual({ made: [], again: 0, shown: true });
      expect(await start(() => false)).toMatchObject({ made: ['setSceneData'] });
    });
  });

  it('keeps the last of some quick changes when the one before it is stored just as the page goes', async () => {
    const before = hold(panel('setTrackVolume', 't', -6));
    tracks = [{ ...tracks[0]!, volume: -6 }];
    (before as (made: boolean, waits: boolean) => void)(true, true); // made, and stored a moment later
    hold(panel('setTrackVolume', 't', -9));
    leave();
    songIsStored(song);
    expect(localStorage).toHaveLength(1);
    expect(await redo()).toEqual([['setTrackVolume', 't', -9]]);
  });

  it('knows when the page is leaving', () => {
    expect(pageIsLeaving()).toBe(false);
    leave();
    expect(pageIsLeaving()).toBe(true);
    window.dispatchEvent(new Event('pageshow'));
    expect(pageIsLeaving()).toBe(false);
  });
});
