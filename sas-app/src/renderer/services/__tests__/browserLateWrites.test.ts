/** @jest-environment jsdom */
import { holdLateEdit, keepLateEdits, pageIsLeaving, redoLateEdits, watchPageLeaving, type SongNow } from '../browserLateWrites';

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
  },
} as unknown as SongNow;

const panel = (method: string, ...args: unknown[]): [string, unknown[]] => ['pluginHost.invoke', ['synth', method, args, 's']];
const words = (value: string): [string, unknown[]] => panel('setSceneData', 's', 'k', value);
const held: Array<() => void> = [];
const hold = ([path, args]: [string, unknown[]]): (() => void) => {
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
  });
  return made;
};

watchPageLeaving();

describe('browserLateWrites', () => {
  beforeEach(() => {
    window.dispatchEvent(new Event('pageshow'));
    localStorage.clear();
    bpm = 120;
    tracks = [{ id: 't', pluginId: 'synth', name: 'Lead', volume: 0 }];
    kept = { 'synth:k': 'warm' };
  });
  afterEach(() => { for (const done of held.splice(0)) done(); });

  it('notes nothing while the page stays, and nothing that is no edit of the song', () => {
    hold(words('x'));
    expect(localStorage).toHaveLength(0);
    leave();
    localStorage.clear();
    hold(panel('auditionNote', 't', 60));
    hold(['deck.play', []]);
    expect(localStorage).toHaveLength(0);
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
    first();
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
    beforeEach(() => { sessionStorage.clear(); hold(words('warm pad')); leave(); });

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

  it('knows when the page is leaving', () => {
    expect(pageIsLeaving()).toBe(false);
    leave();
    expect(pageIsLeaving()).toBe(true);
    window.dispatchEvent(new Event('pageshow'));
    expect(pageIsLeaving()).toBe(false);
  });
});
