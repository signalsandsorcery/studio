/**
 * @jest-environment node
 *
 * The session clipboard (S-097, D-048): the main-process store the editor's
 * ⌘C / ⌘X and the agents' arrangement_copy share, and its IPC surface —
 * scoped to the bound project, shape-checked on the way in, pushed to every
 * window on change (agent copies included), memory only.
 */
import {
  asArrangementId,
  asSceneId,
  asTrackId,
  copyRegion,
  seedDoc,
  type ArrangementClipboard,
  type SceneCatalog,
} from '@signalsandsorcery/arranger-contract';

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = new Map<string, Handler>();
const sent: Array<[string, unknown]> = [];
jest.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: Handler): void => void handlers.set(channel, fn) },
  BrowserWindow: {
    getAllWindows: (): unknown[] => [
      { isDestroyed: (): boolean => false, webContents: { send: (ch: string, payload: unknown): void => void sent.push([ch, payload]) } },
      { isDestroyed: (): boolean => true, webContents: { send: (): void => { throw new Error('a destroyed window got a push'); } } },
    ],
  },
}));

let bound: { id: string } | null = { id: 'p1' };
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: (): { id: string } | null => bound,
    // S-372: the arranger IPC resolves through the bind-window resolver (the same project here).
    resolveBoundProject: (): { id: string } | null => bound,
  },
}));

import { registerArrangementHandlers } from '../arrangement';
import { arrangementClipboard, isArrangementClipboard, ArrangementClipboardStore } from '../../services/arranger/arrangement-clipboard';

const catalog: SceneCatalog = {
  scenes: [{ id: asSceneId('verse'), name: 'Verse', loopBars: 4, meter: '4/4' }],
  tracks: [{ id: asTrackId('kick'), homeSceneId: asSceneId('verse'), panelId: 'drum', name: 'Kick' }],
};
let n = 0;
const doc = seedDoc(catalog, null, { arrangementId: asArrangementId('a1'), projectId: 'p1', name: 'Song', newId: () => `s${++n}` });
const clip = copyRegion(doc, catalog, { spans: [{ trackId: asTrackId('kick'), fromBar: 1, toBar: 2 }] }) as ArrangementClipboard;

const call = (channel: string, ...args: unknown[]): Promise<unknown> => {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`no handler for ${channel}`);
  return fn({}, ...args);
};
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

beforeAll(() => registerArrangementHandlers());
beforeEach(async () => {
  bound = { id: 'p1' };
  arrangementClipboard.set('p1', null, 'editor');
  await flush(); // its own push lands first
  sent.length = 0;
});

describe('the session clipboard store', () => {
  it('holds one clipboard for the project it was copied in; another project reads it as empty; null clears it', () => {
    const store = new ArrangementClipboardStore();
    expect(store.get('p1')).toBeNull();
    store.set('p1', clip, 'editor');
    expect(store.get('p1')).toBe(clip);
    expect(store.get('p2')).toBeNull();
    store.set('p2', clip, 'agent'); // one per session: the newest copy wins
    expect(store.get('p1')).toBeNull();
    store.set('p2', null, 'editor');
    expect(store.get('p2')).toBeNull();
  });

  it('tells every listener (a throwing one does not stop the rest); unsubscribe works', () => {
    const store = new ArrangementClipboardStore();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const seen: string[] = [];
    store.onChange(() => {
      throw new Error('boom');
    });
    const off = store.onChange((c) => seen.push(`${c.projectId}:${c.source}:${c.clipboard?.kind ?? 'empty'}`));
    store.set('p1', clip, 'agent');
    off();
    store.set('p1', null, 'editor');
    expect(seen).toEqual(['p1:agent:region']);
    warn.mockRestore();
  });

  it('isArrangementClipboard accepts the contract shapes only', () => {
    expect(isArrangementClipboard(clip)).toBe(true);
    expect(isArrangementClipboard({ kind: 'sections', v: 1, label: 'Verse', items: [] })).toBe(true);
    for (const bad of [null, 'x', {}, { kind: 'region', v: 2, label: 'x', lanes: [] }, { kind: 'region', v: 1, label: 'x' }, { kind: 'other', v: 1, label: 'x' }]) {
      expect(isArrangementClipboard(bad)).toBe(false);
    }
  });
});

describe('arrangement:clipboardGet / clipboardSet', () => {
  it('set keeps it for the bound project and pushes the change to every live window; get reads it back', async () => {
    expect(await call('arrangement:clipboardSet', clip)).toEqual({ ok: true, data: true });
    expect(await call('arrangement:clipboardGet')).toEqual({ ok: true, data: clip });
    await flush();
    expect(sent).toEqual([['arrangement:clipboard-changed', { projectId: 'p1', clipboard: clip, source: 'editor' }]]);

    bound = { id: 'p2' };
    expect(await call('arrangement:clipboardGet')).toEqual({ ok: true, data: null }); // not this project's
  });

  it("an agent's copy (the store, from a tool) reaches the windows too, marked as the agent's", async () => {
    arrangementClipboard.set('p1', clip, 'agent');
    await flush();
    expect(sent).toEqual([['arrangement:clipboard-changed', { projectId: 'p1', clipboard: clip, source: 'agent' }]]);
  });

  it('refuses a malformed clipboard and a missing project; null clears', async () => {
    expect(await call('arrangement:clipboardSet', { kind: 'region', v: 1 })).toMatchObject({ ok: false, error: 'Not an arrangement clipboard.' });
    await call('arrangement:clipboardSet', clip);
    expect(await call('arrangement:clipboardSet', null)).toEqual({ ok: true, data: true });
    expect(await call('arrangement:clipboardGet')).toEqual({ ok: true, data: null });
    bound = null;
    expect(await call('arrangement:clipboardGet')).toMatchObject({ ok: false, errorCode: 'NO_PROJECT' });
    expect(await call('arrangement:clipboardSet', clip)).toMatchObject({ ok: false, errorCode: 'NO_PROJECT' });
  });
});
