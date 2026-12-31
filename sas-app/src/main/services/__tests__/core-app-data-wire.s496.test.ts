/**
 * @jest-environment node
 *
 * S-496 (L5 S6; doc 12 §8, §8.1, §8.2; ADR 0006 D27, D28, D32): the app-data client over the S6 fake core, side-write
 * durability, the host's entity-data writer (per-key order, latest wins, busy retry, undo class, key mapping), the
 * core cloud identity (documentId, the sync state keyed by it, the push gate), and the 429 plan-limit words.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FakeCoreS6, installFakeCoreS6, uninstallFakeCoreS6 } from './fixtures/core-s6-fake-core';
import { IDS } from './fixtures/core-s3-transcripts';
import { coreAppDataBeforeClose, coreAppDataClient, coreAppDataOnClose, coreAppDataOnEvent, SideWriteTracker } from '../core-app-data';
import { coreClipPlacementFor, installCorePanelDataPort, makeCorePanelDataStorage } from '../core-panel-data-storage';
import { corePanelDataPort, registerCorePanelDataPort } from '../core-panel-data-port';
import { trackOwnerIntent } from '../core-meta';
import { peekCoreDocumentStore } from '../core-document-runtime';
import { CoreEntityDataWriter, mapLegacyPanelKey, readEntityData, undoClassFor, BUSY_RETRY_DELAYS_MS, PER_KEY_INTERVAL_MS } from '../core-entity-data';
import { readCoreSongLyrics, writeCoreSongLyrics } from '../core-song-lyrics';
import { setCoreProjectClosing } from '../core-project-state';
import {
  CoreCloudSyncStore,
  _setCoreCloudSyncStoreForTests,
  coreCloudDocumentId,
  corePushLimitMessage,
  gateCoreCloudPush,
  onFreshCoreDocumentId,
  type PushGateDeps,
  type PushGateProject,
} from '../core-cloud-identity';
import { parseArrangerLimit } from '../arranger/arranger-limit';
import { parseCoreIdentity } from '../core-identity';

let fake: FakeCoreS6;

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  fake = installFakeCoreS6(new FakeCoreS6());
  fake.forwardEventsTo(coreAppDataOnEvent);
});

afterEach(() => {
  coreAppDataOnClose();
  setCoreProjectClosing(false);
  uninstallFakeCoreS6();
  _setCoreCloudSyncStoreForTests(null);
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('the app-data client (wire shapes)', () => {
  it('pluginData put/get (arrangement scope) with the actor; the reply is at acceptance, never committed', async () => {
    const put = await coreAppDataClient().pluginDataPut('sas:lyrics', 'arr-1', 'song', { version: 1 }, { actor: 'app' });
    expect(put).toMatchObject({ ok: true, data: { committed: false, staged: false } });
    expect(fake.calls[fake.calls.length - 1]).toEqual({
      method: 'pluginData.put',
      params: { pluginId: 'sas:lyrics', scope: 'arrangement', scopeId: 'arr-1', key: 'song', actor: 'app', value: { version: 1 } },
    });
    const got = await coreAppDataClient().pluginDataGet('sas:lyrics', 'arr-1', ['song', 'other']);
    expect(got).toMatchObject({ ok: true, data: { song: { value: { version: 1 } }, other: null } });
  });

  it('the close barrier and a read-only document refuse side writes up front (nothing sent)', async () => {
    setCoreProjectClosing(true);
    expect(await coreAppDataClient().journalPut('x', { actor: 'app' })).toMatchObject({ ok: false, errorCode: 'PROJECT_CLOSING', retryable: false });
    setCoreProjectClosing(false);
    uninstallFakeCoreS6();
    fake = installFakeCoreS6(new FakeCoreS6(), { readOnly: true, readOnlyWhy: 'reader', mode: 'reader' });
    expect(await coreAppDataClient().pluginDataPut('p', 's', 'k', 1, { actor: 'app' })).toMatchObject({ ok: false, errorCode: 'READ_ONLY' });
    expect(fake.calls.filter((c) => c.method.endsWith('.put'))).toEqual([]);
  });

  it('the core\'s closing refusal (ENGINE_BUSY why closing) is PROJECT_CLOSING, never retryable', async () => {
    fake.failNextAppData = { method: 'journal.put', errorCode: 'ENGINE_BUSY', error: 'closing', details: { retryable: true, why: 'closing' } };
    expect(await coreAppDataClient().journalPut('x', { actor: 'app' })).toMatchObject({ ok: false, errorCode: 'PROJECT_CLOSING', retryable: false });
  });

  it('resolveIdentity reads the settled identity', async () => {
    const r = await coreAppDataClient().resolveIdentity(false, { actor: 'app' });
    expect(r).toMatchObject({ ok: true, data: { projectId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', identity: { state: 'ok', copiedFrom: IDS.project } } });
  });
});

describe('side-write durability (sideFileChanged)', () => {
  it('coalesced puts: the earlier write is superseded when the later one commits; matched by path', async () => {
    const t = new SideWriteTracker();
    const a = t.track('f', 'sha-a');
    const b = t.track('f', 'sha-b');
    const other = t.track('g', 'sha-g');
    t.onSideFileChanged({ path: 'g', sha: 'sha-b', committed: true, generation: 2 }); // another path: nothing
    expect(t.size()).toBe(3);
    t.onSideFileChanged({ path: 'f', sha: 'sha-b', committed: true, generation: 2 });
    expect(await a).toBe('superseded');
    expect(await b).toBe('committed');
    t.onSideFileChanged({ path: 'g', sha: 'sha-g', committed: false, failed: true });
    expect(await other).toBe('failed');
    expect(t.size()).toBe(0);
  });

  it('the lyrics side file: written, then durable at the commit; read back with its sha', async () => {
    const w = await writeCoreSongLyrics('arr-9', { version: 1, sections: [], spare: [] } as never, null);
    expect(w.ok).toBe(true);
    if (!w.ok) return;
    fake.commit();
    expect(await w.data.durable).toBe('committed');
    const r = await readCoreSongLyrics('arr-9');
    expect(r.ok && r.data.sha).toBe(w.data.sha);
  });
});

describe('the host entity-data writer (D27 host rules)', () => {
  function writer(): { w: CoreEntityDataWriter; notes: string[]; clock: { t: number } } {
    const notes: string[] = [];
    const clock = { t: 1_000 };
    const w = new CoreEntityDataWriter({
      now: () => clock.t,
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      notify: (m) => notes.push(m),
      warn: () => undefined,
    });
    return { w, notes, clock };
  }
  const puts = () => fake.calls.filter((c) => c.method === 'entity.putData').map((c) => c.params);

  it('the undo class is the ledger\'s: listed view state, consents and drafts are undo:false', () => {
    for (const k of ['sas:host/collapsed', '@x/synthv/synthvLyricBibleConsent', '@x/p/track:ui', '@x/p/groupUi', '@x/p/transitionDesigner:draft']) expect(undoClassFor(k)).toBe(false);
    // B2: "backfill" is a property of a write, never of a key name; prompts are undoable.
    for (const k of ['@x/drum/kit', '@x/synthv/synthvWords', '@x/p/prompt', '@x/p/backfill', '@x/p/viewStateish']) expect(undoClassFor(k)).toBe(true);
  });

  it('legacy keys: track:<id>:<name> of a scene track goes to the track; others stay on the scene; odd names are hashed', () => {
    expect(mapLegacyPanelKey('@sas/drum', 'scene', IDS.verse, `track:${IDS.bass}:kit`, [IDS.bass])).toEqual({ target: { kind: 'track', id: IDS.bass }, key: '@sas/drum/kit' });
    expect(mapLegacyPanelKey('@sas/drum', 'scene', IDS.verse, `track:${IDS.lead}:kit`, [IDS.bass])).toMatchObject({ target: { kind: 'scene', id: IDS.verse } });
    const odd = mapLegacyPanelKey('@sas/drum', 'project', null, 'has space');
    expect(odd?.key).toMatch(/^@sas\/drum\/h\.[0-9a-f]{32}$/);
    expect(odd?.originalKey).toBe('has space');
    expect(mapLegacyPanelKey('@sas/drum', 'global', null, 'x')).toBeNull();
    expect(mapLegacyPanelKey('@sas/drum', 'arrangement', 'a', 'x')).toBeNull();
  });

  it('blocks a copy while mapping or after a failed buffered value, but only for that source', async () => {
    const { w } = writer();
    const storage = makeCorePanelDataStorage(w);
    const source = { kind: 'scene' as const, sceneId: IDS.verse };
    const caller = { actor: 'app', pluginId: '@sas/pad' };
    const capture = () => storage.captureSceneCopy!(IDS.verse, [IDS.drums]);
    const before = capture();
    expect(before()).toBe(true);
    jest.spyOn(fake, 'coreEntityPutData').mockResolvedValueOnce({ ok: false, errorCode: 'INVALID_PARAMS', error: 'refused' });
    const pending = storage.set(caller, source, 'fx', 1);
    expect(before()).toBe(false);
    expect(capture()()).toBe(false);
    await pending;
    await w.drain();
    expect(capture()()).toBe(false);
    expect(storage.captureSceneCopy!(IDS.chorus, [])()).toBe(true);
    await storage.set(caller, source, 'fx', 2);
    await w.flush();
    expect(capture()()).toBe(true);
    expect(before()).toBe(false);
    const next = capture();
    w.put({ kind: 'track', id: IDS.drums }, '@sas/pad/fx', 3);
    expect(next()).toBe(false);
    await w.drain();
    expect(next()).toBe(false);
    expect(capture()()).toBe(true);
  });

  it('latest wins per key and at most one write per key per interval (the final value always goes); no ifRef, no baseSeq', async () => {
    jest.useFakeTimers();
    const { w, clock } = writer();
    const target = { kind: 'scene' as const, id: IDS.verse };
    w.put(target, '@sas/pad/fx', { v: 1 });
    w.put(target, '@sas/pad/fx', { v: 2 });
    w.put(target, '@sas/pad/fx', { v: 3 });
    await jest.advanceTimersByTimeAsync(0);
    expect(puts().map((p) => p.value)).toEqual([{ v: 1 }]);
    expect(w.waitingValue(target, '@sas/pad/fx')).toEqual({ has: true, value: { v: 3 } });
    clock.t += PER_KEY_INTERVAL_MS;
    await jest.advanceTimersByTimeAsync(PER_KEY_INTERVAL_MS);
    expect(puts().map((p) => p.value)).toEqual([{ v: 1 }, { v: 3 }]);
    for (const p of puts()) {
      expect(p).not.toHaveProperty('ifRef');
      expect(p).not.toHaveProperty('baseSeq');
      expect(p).toMatchObject({ target: { kind: 'scene', id: IDS.verse }, key: '@sas/pad/fx', undo: true, actor: 'app' });
    }
  });

  it('ENGINE_BUSY is retried (bounded); after the last try the user is told once, never a panel .catch', async () => {
    jest.useFakeTimers();
    const { w, notes } = writer();
    const busy = { ok: false as const, errorCode: 'ENGINE_BUSY', error: 'busy', details: { retryable: true } };
    const spy = jest.spyOn(fake, 'coreEntityPutData').mockResolvedValue(busy);
    w.put({ kind: 'project' }, '@sas/pad/x', 1);
    for (const d of BUSY_RETRY_DELAYS_MS) await jest.advanceTimersByTimeAsync(d);
    await jest.advanceTimersByTimeAsync(0);
    expect(spy).toHaveBeenCalledTimes(BUSY_RETRY_DELAYS_MS.length + 1);
    expect(notes).toHaveLength(1);
  });

  it('a close mid-queue drops what waits (never sent into the next project) and says so once; PROJECT_CLOSING is not shown', async () => {
    jest.useFakeTimers();
    const { w, notes } = writer();
    w.put({ kind: 'project' }, '@sas/pad/a', 1);
    w.put({ kind: 'project' }, '@sas/pad/a', 2);
    expect(w.reset()).toEqual(['@sas/pad/a']);
    // S2: the dropped key is told, once.
    expect(notes).toEqual(['A panel setting may not have been saved before the project closed.']);
    await jest.advanceTimersByTimeAsync(PER_KEY_INTERVAL_MS * 2);
    expect(puts().map((p) => p.value)).toEqual([1]);
    setCoreProjectClosing(true);
    w.put({ kind: 'project' }, '@sas/pad/b', 1);
    await jest.advanceTimersByTimeAsync(0);
    expect(notes).toHaveLength(1); // PROJECT_CLOSING itself is not shown
  });

  it('what waits only for its turn is sent when a tool is done; a busy engine is not asked sooner', async () => {
    jest.useFakeTimers();
    const { w } = writer();
    w.put({ kind: 'project' }, '@sas/pad/a', 1);
    w.put({ kind: 'project' }, '@sas/pad/a', 2);
    const sent = w.sendWaiting();
    await jest.advanceTimersByTimeAsync(0);
    await sent;
    expect(puts().map((p) => p.value)).toEqual([1, 2]);
    w.put({ kind: 'project' }, '@sas/pad/a', 3);
    void w.sendWaiting();
    await jest.advanceTimersByTimeAsync(0);
    expect(puts().map((p) => p.value)).toEqual([1, 2, 3]);
    w.put({ kind: 'project' }, '@sas/pad/a', 4);
    await jest.advanceTimersByTimeAsync(0);
    expect(puts()).toHaveLength(3); // a hand that drags is still kept to its pace
    await jest.advanceTimersByTimeAsync(PER_KEY_INTERVAL_MS);
    expect(puts()).toHaveLength(4);
    const refused = jest.spyOn(fake, 'coreEntityPutData').mockResolvedValue({ ok: false as const, errorCode: 'ENGINE_BUSY', error: 'busy', details: { retryable: true } });
    w.put({ kind: 'project' }, '@sas/pad/a', 5);
    void w.sendWaiting();
    await jest.advanceTimersByTimeAsync(0);
    expect(refused).toHaveBeenCalledTimes(1); // it sleeps
    w.put({ kind: 'project' }, '@sas/pad/a', 6);
    void w.sendWaiting();
    await jest.advanceTimersByTimeAsync(0);
    expect(refused).toHaveBeenCalledTimes(1);
    refused.mockRestore();
  });

  it('a tool that is done waits for a change that is on its way already, and for no other', async () => {
    jest.useFakeTimers();
    const { w } = writer();
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    const real = fake.coreEntityPutData.bind(fake);
    const put = jest.spyOn(fake, 'coreEntityPutData').mockImplementation(async (...args) => { await held; return real(...args); });
    w.put({ kind: 'project' }, '@sas/pad/a', 1); // nothing was sent before it: it leaves at once
    let done = false;
    const sent = w.sendWaiting().then(() => { done = true; });
    await jest.advanceTimersByTimeAsync(PER_KEY_INTERVAL_MS);
    expect(put).toHaveBeenCalledTimes(1);
    expect(done).toBe(false);
    answer();
    await jest.advanceTimersByTimeAsync(0);
    await sent;
    expect(puts().map((p) => p.value)).toEqual([1]);
    put.mockRestore();
    await w.sendWaiting(); // nothing is on its way: no wait
    const refused = jest.spyOn(fake, 'coreEntityPutData').mockResolvedValue({ ok: false as const, errorCode: 'ENGINE_BUSY', error: 'busy', details: { retryable: true } });
    w.put({ kind: 'project' }, '@sas/pad/b', 1);
    await jest.advanceTimersByTimeAsync(0); // refused: it sleeps before it asks again
    let free = false;
    void w.sendWaiting().then(() => { free = true; });
    await jest.advanceTimersByTimeAsync(0);
    expect(free).toBe(true);
    refused.mockRestore();
  });

  it('reads: a value still waiting here wins over the core\'s answer', async () => {
    jest.useFakeTimers();
    const { w } = writer();
    fake.data.set(`scene:${IDS.verse}\u0000@sas/pad/fx`, { v: 'core' });
    w.put({ kind: 'scene', id: IDS.verse }, '@sas/pad/fx', { v: 'sent' });
    w.put({ kind: 'scene', id: IDS.verse }, '@sas/pad/fx', { v: 'waiting' });
    await jest.advanceTimersByTimeAsync(0);
    const r = await readEntityData(w, { kind: 'scene', id: IDS.verse }, ['@sas/pad/fx', '@sas/pad/none']);
    expect(r).toEqual({ ok: true, data: { '@sas/pad/fx': { v: 'waiting' }, '@sas/pad/none': null } });
  });
});

describe('the panel-data storage (S-497\'s port shape)', () => {
  it('a scene key of one of its tracks lands on the track; getAll reassembles scene + tracks under the panel\'s own keys', async () => {
    jest.useFakeTimers();
    const notes: string[] = [];
    const w = new CoreEntityDataWriter({ now: () => Date.now(), setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>), notify: (m) => notes.push(m), warn: () => undefined });
    const storage = makeCorePanelDataStorage(w);
    const caller = { pluginId: '@sas/drum', actor: 'plugin:@sas/drum' };
    const scope = { kind: 'scene' as const, sceneId: IDS.verse };
    await storage.set(caller, scope, `track:${IDS.bass}:kit`, { name: '808' });
    await storage.set(caller, scope, 'pattern', [1, 0, 1, 0]);
    await storage.set(caller, scope, 'has space', 'odd');
    await jest.advanceTimersByTimeAsync(0);
    await w.drain();
    jest.useRealTimers();
    await peekCoreDocumentStore()?.resync();
    const sent = fake.calls.filter((c) => c.method === 'entity.putData').map((c) => [c.params.target, c.params.key, c.params.actor]);
    expect(sent).toEqual([
      [{ kind: 'track', id: IDS.bass }, '@sas/drum/kit', 'plugin:@sas/drum'],
      [{ kind: 'scene', id: IDS.verse }, '@sas/drum/pattern', 'plugin:@sas/drum'],
      [{ kind: 'scene', id: IDS.verse }, expect.stringMatching(/^@sas\/drum\/h\./), 'plugin:@sas/drum'],
    ]);
    expect(await storage.get(caller, scope, `track:${IDS.bass}:kit`)).toEqual({ name: '808' });
    expect(await storage.get(caller, scope, 'has space')).toBe('odd');
    expect(await storage.getAll(caller, scope)).toEqual({ [`track:${IDS.bass}:kit`]: { name: '808' }, pattern: [1, 0, 1, 0], 'has space': 'odd' });
    // Another plugin's keys are not this plugin's.
    expect(await storage.getAll({ pluginId: '@sas/pad', actor: 'plugin:@sas/pad' }, scope)).toEqual({});
    expect(notes).toEqual([]);
  });

  describe('ported Synth History', () => {
    const pluginId = '@signalsandsorcery/synth-generator';
    const portedPluginId = 'sas-synth-plugin';
    const caller = { pluginId, actor: `plugin:${pluginId}` };
    const portedCaller = { pluginId: portedPluginId, actor: `plugin:${portedPluginId}` };
    const scope = { kind: 'scene' as const, sceneId: IDS.verse };
    const panelKey = `track:${IDS.bass}:soundHistory`;
    const target = { kind: 'track', id: IDS.bass };
    const history = {
      entries: [
        { label: 'Preset A', descriptor: { presetId: 'preset-a', stateType: 'valuetree', state: 'AQE=' } },
        { label: 'Preset B', descriptor: { presetId: 'preset-b', stateType: 'valuetree', state: 'AgI=' } },
      ],
      cursor: 1,
    };
    const empty = { entries: [], cursor: -1 };

    async function storeHistory(owner: string, value: unknown): Promise<void> {
      const mapped = mapLegacyPanelKey(owner, 'scene', IDS.verse, panelKey, [IDS.bass]);
      expect(mapped).toEqual({ target, key: `${owner}/soundHistory` });
      const serialized = JSON.parse(JSON.stringify(value)) as unknown;
      expect(await fake.coreEntityPutData({ ...mapped, value: serialized, undo: false })).toMatchObject({ ok: true });
      await peekCoreDocumentStore()?.resync();
    }

    it.each([
      ['current namespace', pluginId],
      ['ported namespace', portedPluginId],
    ])('hydrates serialized Synth History in the %s', async (_label, owner) => {
      await storeHistory(owner, history);
      const storage = makeCorePanelDataStorage();
      const storedCaller = { pluginId: owner, actor: `plugin:${owner}` };
      expect(await storage.getAll(storedCaller, scope)).toEqual({ [panelKey]: history });
      fake.calls.length = 0;

      expect(await storage.get(caller, scope, panelKey)).toEqual(history);
      expect(await storage.getAll(caller, scope)).toEqual({ [panelKey]: history });
      expect(fake.calls.some(call => call.method === 'entity.putData')).toBe(false);
    });

    it.each([history, empty])('preserves the canonical value when both owners have History (%j)', async value => {
      await storeHistory(portedPluginId, { ...history, cursor: 0 });
      await storeHistory(pluginId, value);
      const storage = makeCorePanelDataStorage();
      fake.calls.length = 0;

      expect(await storage.get(caller, scope, panelKey)).toEqual(value);
      expect(await storage.getAll(caller, scope)).toEqual({ [panelKey]: value });
      expect(fake.calls.some(call => JSON.stringify(call.params).includes(`${portedPluginId}/soundHistory`))).toBe(false);
    });

    it('does not expose other ported keys or History across callers, scenes or scopes', async () => {
      await storeHistory(portedPluginId, history);
      expect(await fake.coreEntityPutData({ target, key: `${portedPluginId}/prompt`, value: 'legacy prompt' })).toMatchObject({ ok: true });
      const scene = { kind: 'scene' as const, id: IDS.verse };
      expect(await fake.coreEntityPutData({ target: scene, key: `${portedPluginId}/soundHistory`, value: history })).toMatchObject({ ok: true });
      await peekCoreDocumentStore()?.resync();
      const storage = makeCorePanelDataStorage();
      const otherCaller = { pluginId: '@sas/pad', actor: 'plugin:@sas/pad' };
      const otherScene = { kind: 'scene' as const, sceneId: IDS.chorus };

      expect(await storage.getAll(caller, scope)).toEqual({ [panelKey]: history });
      expect(await storage.get(caller, scope, 'soundHistory')).toBeNull();
      expect(await storage.get(caller, scope, `track:${IDS.bass}:prompt`)).toBeNull();
      expect(await storage.get(otherCaller, scope, panelKey)).toBeNull();
      expect(await storage.getAll(otherCaller, scope)).toEqual({});
      expect(await storage.get(caller, otherScene, panelKey)).toBeNull();
      expect(await storage.getAll(caller, otherScene)).toEqual({});
      expect(await storage.getAll(caller, { kind: 'project' })).toEqual({});
    });

    it.each(['delete', 'null write', 'accepted null write'] as const)('keeps History empty after a %s and a fresh read', async mode => {
      await storeHistory(portedPluginId, history);
      await storeHistory(pluginId, { ...history, cursor: 0 });
      jest.useFakeTimers();
      const storage = makeCorePanelDataStorage();

      if (mode === 'delete') await storage.delete(caller, scope, panelKey);
      else if (mode === 'null write') await storage.set(caller, scope, panelKey, null);
      else await storage.setAccepted(caller, scope, panelKey, null);
      expect(await storage.get(caller, scope, panelKey)).toEqual(empty);
      expect(await storage.getAll(caller, scope)).toEqual({ [panelKey]: empty });

      await jest.advanceTimersByTimeAsync(0);
      jest.useRealTimers();
      await peekCoreDocumentStore()?.resync();
      const fresh = makeCorePanelDataStorage();
      expect(await fresh.get(caller, scope, panelKey)).toEqual(empty);
      expect(await fresh.getAll(caller, scope)).toEqual({ [panelKey]: empty });
      expect(await fresh.get(portedCaller, scope, panelKey)).toEqual(history);
    });

    it('still deletes the canonical key when there is no ported History', async () => {
      await storeHistory(pluginId, history);
      jest.useFakeTimers();
      const storage = makeCorePanelDataStorage();
      await storage.delete(caller, scope, panelKey);
      await jest.advanceTimersByTimeAsync(0);
      jest.useRealTimers();
      await peekCoreDocumentStore()?.resync();
      expect(await storage.getAll(caller, scope)).toEqual({});
    });
  });

  it('a close flushes what waits (before the close starts) and drops nothing sent; after it nothing is sent', async () => {
    jest.useFakeTimers();
    const w = new CoreEntityDataWriter({ now: () => Date.now(), setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>), notify: () => undefined, warn: () => undefined });
    const storage = makeCorePanelDataStorage(w);
    const caller = { pluginId: '@sas/pad', actor: 'plugin:@sas/pad' };
    await storage.set(caller, { kind: 'project' }, 'a', 1);
    await jest.advanceTimersByTimeAsync(0);
    await storage.set(caller, { kind: 'project' }, 'a', 2); // waits for the per-key interval
    const flushing = coreAppDataBeforeClose(1_000);
    expect(flushing).not.toBeNull();
    await jest.advanceTimersByTimeAsync(0);
    await flushing;
    coreAppDataOnClose();
    expect(fake.calls.filter((c) => c.method === 'entity.putData').map((c) => c.params.value)).toEqual([1, 2]);
  });
});

describe('setAccepted (S-871 P3a: a write the caller must know landed)', () => {
  const caller = { pluginId: 'sas-app', actor: 'plugin:sas-app' };

  it('resolves only once the core applied the value, sent at once (never queued behind the per-key interval)', async () => {
    const storage = makeCorePanelDataStorage();
    await storage.setAccepted(caller, { kind: 'project' }, 'projectSamples', { v: 1, samples: [] });
    const sent = fake.calls.filter((c) => c.method === 'entity.putData').map((c) => [c.params.key, c.params.undo]);
    expect(sent).toEqual([['sas-app/projectSamples', false]]);
    await storage.setAccepted(caller, { kind: 'project' }, 'projectSamples', { v: 1, samples: [{ n: 2 }] });
    expect(fake.calls.filter((c) => c.method === 'entity.putData').length).toBe(2);
    expect(await storage.get(caller, { kind: 'project' }, 'projectSamples')).toEqual({ v: 1, samples: [{ n: 2 }] });
  });

  it('a busy core is retried (bounded); a refusal rejects, where the queued set only tells the user', async () => {
    const storage = makeCorePanelDataStorage();
    const real = fake.coreEntityPutData.bind(fake);
    let calls = 0;
    jest.spyOn(fake, 'coreEntityPutData').mockImplementation(async (p) => {
      calls++;
      if (calls === 1) return { ok: false, errorCode: 'ENGINE_BUSY', error: 'the writer is busy; retry', details: { retryable: true } };
      return real(p);
    });
    await storage.setAccepted(caller, { kind: 'project' }, 'projectSamples', { v: 1 });
    expect(calls).toBe(2);
    expect(await storage.get(caller, { kind: 'project' }, 'projectSamples')).toEqual({ v: 1 });
    jest.restoreAllMocks();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(fake, 'coreEntityPutData').mockResolvedValue({ ok: false, errorCode: 'INTERNAL_ERROR', error: 'injected' });
    await expect(storage.setAccepted(caller, { kind: 'project' }, 'projectSamples', { v: 2 })).rejects.toThrow(/INTERNAL_ERROR: injected/);
    // the queued set resolves whatever the core answers (D27: the SDK swallows write errors)
    await expect(storage.set(caller, { kind: 'project' }, 'projectSamples', { v: 3 })).resolves.toBeUndefined();
  }, 20_000);
});

describe('S5 wiring (mgmt rulings on S-497)', () => {
  it('installs into S5\'s port once; the clip placement (offset, cue points) is read from the track\'s panel data', async () => {
    const storage = installCorePanelDataPort();
    expect(corePanelDataPort()).toBe(storage);
    expect(installCorePanelDataPort()).toBe(storage);
    const t = `track:${IDS.bass}`;
    fake.data.set(`track:${IDS.bass}\u0000@sas/loops/offset_samples`, 4410);
    fake.data.set(`track:${IDS.bass}\u0000@sas/loops/cue_points`, [0, 22050]);
    expect(await coreClipPlacementFor(storage, '@sas/loops', IDS.verse, IDS.bass)).toEqual({ offsetSamples: 4410, cuePoints: [0, 22050], rawCuePoints: null });
    expect(t).toContain(IDS.bass);
    registerCorePanelDataPort(null);
  });

  it('the owner meta write: app.owner = pluginId on the track', () => {
    expect(trackOwnerIntent(IDS.bass, '@sas/drum')).toEqual({ ok: true, intent: { command: 'meta.patch', params: { target: { kind: 'track', id: IDS.bass }, set: { 'app.owner': '@sas/drum' }, remove: [] } } });
    expect(trackOwnerIntent(IDS.bass, null)).toMatchObject({ ok: true, intent: { params: { set: {}, remove: ['app.owner'] } } });
  });
});

describe('the cloud identity of a core project (doc 12 §8.2, D-350)', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-s496-cloud-'));
    _setCoreCloudSyncStoreForTests(new CoreCloudSyncStore(path.join(dir, 'core-cloud-sync.json')));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('the documentId is project.id; the sync state is keyed by it and a fresh id starts empty (the old id keeps its own)', () => {
    expect(coreCloudDocumentId({ uuid: IDS.project })).toBe(IDS.project);
    const store = new CoreCloudSyncStore(path.join(dir, 's.json'));
    _setCoreCloudSyncStoreForTests(store);
    store.set(IDS.project, { remoteProjectId: 'remote-1', syncedDraftId: 'd-1' });
    store.set('fresh-id', { remoteProjectId: 'stale', syncedDraftId: null });
    onFreshCoreDocumentId('fresh-id', () => undefined);
    expect(store.get('fresh-id')).toBeNull();
    expect(store.get(IDS.project)).toMatchObject({ remoteProjectId: 'remote-1' });
    // Persisted: a new store over the same file sees the same.
    expect(new CoreCloudSyncStore(path.join(dir, 's.json')).get(IDS.project)).toMatchObject({ syncedDraftId: 'd-1' });
  });

  function gate(project: PushGateProject, answers: number[], unavailable: string | null = null): { deps: PushGateDeps; asked: string[]; adopted: Array<[string, unknown]> } {
    const asked: string[] = [];
    const adopted: Array<[string, unknown]> = [];
    return {
      asked,
      adopted,
      deps: {
        interactive: () => true,
        project: () => project,
        identityUnavailable: () => unavailable,
        ask: async (q) => {
          asked.push(q.message);
          return answers.shift() ?? q.buttons.length - 1;
        },
        adoptResolved: (id, identity) => adopted.push([id, identity]),
        actor: () => 'app',
      },
    };
  }
  const proj = (state: string, why?: string, extra: Record<string, unknown> = {}): PushGateProject => ({
    uuid: IDS.project,
    name: 'Song',
    path: '/Users/someone/Music/Signals and Sorcery/Song.sasproject',
    readOnly: false,
    identity: parseCoreIdentity({ state, copiedFrom: null, ...(why ? { why } : {}), ...extra }),
  });

  it('ok pushes under project.id without asking', async () => {
    const g = gate(proj('ok'), []);
    expect(await gateCoreCloudPush(g.deps, { interactive: true })).toEqual({ allowed: true, documentId: IDS.project });
    expect(g.asked).toEqual([]);
  });

  it('unverified asks once: Yes keeps the id (resolveIdentity keep:true); No re-identifies and pushes under the fresh id', async () => {
    const yes = gate(proj('unverified', 'registryRecovered'), [0]);
    expect(await gateCoreCloudPush(yes.deps, { interactive: true })).toEqual({ allowed: true, documentId: IDS.project, resolved: 'kept' });
    expect(yes.asked).toEqual(['Is this the original "Song"?']);
    expect(fake.calls.find((c) => c.method === 'project.resolveIdentity')?.params).toEqual({ keep: true, actor: 'app' });
    const no = gate(proj('unverified', 'registryWriteFailed'), [1]);
    expect(await gateCoreCloudPush(no.deps, { interactive: true })).toEqual({ allowed: true, documentId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', resolved: 'reidentified' });
    expect(no.adopted[0]?.[0]).toBe('ffffffff-ffff-4fff-8fff-ffffffffffff');
  });

  it('a cancelled confirm pushes nothing and settles nothing', async () => {
    const g = gate(proj('unverified', 'registryRecovered'), [2]);
    expect(await gateCoreCloudPush(g.deps, { interactive: true })).toMatchObject({ allowed: false, cancelled: true });
    expect(fake.calls.filter((c) => c.method === 'project.resolveIdentity')).toEqual([]);
  });

  it('keep:true that comes back conflict (the original appeared meanwhile) is never a silent push', async () => {
    fake.resolveTo = () => ({ ok: true, data: { success: true, projectId: IDS.project, identity: { state: 'conflict', why: 'unverifiedPeer', copiedFrom: null, otherPath: '/o.sasproject' } } });
    const g = gate(proj('unverified', 'registryRecovered'), [0]);
    expect(await gateCoreCloudPush(g.deps, { interactive: true })).toMatchObject({ allowed: false });
  });

  it('conflict asks the D-354 question (this folder / the other folder / later)', async () => {
    const g = gate(proj('conflict', 'unverifiedPeer', { otherPath: '/Volumes/B/Song.sasproject' }), [1]);
    expect(await gateCoreCloudPush(g.deps, { interactive: true })).toMatchObject({ allowed: true, resolved: 'reidentified' });
    expect(g.asked[0]).toMatch(/Two copies of "Song" claim the same cloud arrangements/);
    const later = gate(proj('conflict', 'unverifiedPeer'), [2]);
    expect(await gateCoreCloudPush(later.deps, { interactive: true })).toMatchObject({ allowed: false, cancelled: true });
  });

  it('IDENTITY_VOLUME_UNKNOWN is worded, not looped', async () => {
    fake.failNextAppData = { method: 'project.resolveIdentity', errorCode: 'IDENTITY_VOLUME_UNKNOWN', error: 'no volume' };
    const g = gate(proj('unverified', 'registryRecovered'), [0]);
    const r = await gateCoreCloudPush(g.deps, { interactive: true });
    expect(r).toMatchObject({ allowed: false });
    expect(r.allowed === false && r.reason).toMatch(/disk cannot be identified/);
  });

  it('duplicate, busy, volumeUnknown, noRegistry and identityUnavailable refuse without asking', async () => {
    for (const p of [proj('duplicate', 'readOnly'), proj('busy', 'registryBusy', { retryable: true }), proj('unverified', 'volumeUnknown'), proj('unverified', 'noRegistry')]) {
      const g = gate(p, [0]);
      expect(await gateCoreCloudPush(g.deps, { interactive: true })).toMatchObject({ allowed: false });
      expect(g.asked).toEqual([]);
    }
    const u = gate(proj('ok'), [0], 'no registry');
    expect(await gateCoreCloudPush(u.deps, { interactive: true })).toMatchObject({ allowed: false });
    expect(u.asked).toEqual([]);
  });
});

describe('NN2: a push with no interactive flag from its caller never asks', () => {
  it('CLI / HTTP / agent pushes get the question as text', async () => {
    const p: PushGateProject = { uuid: IDS.project, name: 'Song', path: '/x/Song.sasproject', readOnly: false, identity: parseCoreIdentity({ state: 'unverified', why: 'registryRecovered', copiedFrom: null }) };
    let asked = 0;
    const deps: PushGateDeps = { interactive: () => true, project: () => p, identityUnavailable: () => null, ask: async () => { asked++; return 0; }, adoptResolved: () => undefined, actor: () => 'cli' };
    expect(await gateCoreCloudPush(deps)).toMatchObject({ allowed: false, needsAnswer: true });
    expect(asked).toBe(0);
  });

  it('NN3: a project change during the RPC is not adopted', async () => {
    let cur: PushGateProject | null = { uuid: IDS.project, name: 'Song', path: '/x/Song.sasproject', readOnly: false, identity: parseCoreIdentity({ state: 'unverified', why: 'registryRecovered', copiedFrom: null }) };
    const adopted: string[] = [];
    fake.resolveTo = () => {
      cur = { ...(cur as PushGateProject), path: '/x/Other.sasproject' };
      return { ok: true, data: { success: true, projectId: IDS.project, identity: { state: 'ok', copiedFrom: null } } };
    };
    const deps: PushGateDeps = { interactive: () => true, project: () => cur, identityUnavailable: () => null, ask: async () => 0, adoptResolved: (id) => adopted.push(id), actor: () => 'app' };
    expect(await gateCoreCloudPush(deps, { interactive: true })).toMatchObject({ allowed: false });
    expect(adopted).toEqual([]);
  });
});

describe('NN4: the cloud sync file', () => {
  it('a read error other than "no file" refuses and never overwrites; a failed persist leaves the cache as it was', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-s496-nn4-'));
    try {
      const asDir = path.join(dir, 'is-a-dir.json');
      fs.mkdirSync(asDir);
      const bad = new CoreCloudSyncStore(asDir);
      expect(() => bad.set('d', { remoteProjectId: 'r' })).toThrow(/cannot be read/);
      expect(fs.statSync(asDir).isDirectory()).toBe(true);
      const file = path.join(dir, 'ok.json');
      const store = new CoreCloudSyncStore(file);
      store.set('d1', { remoteProjectId: 'r1' });
      const before = fs.readFileSync(file);
      const tmp = `${file}.tmp`;
      fs.mkdirSync(tmp); // The pending write cannot open a directory as a file.
      expect(() => store.set('d2', { remoteProjectId: 'r2' })).toThrow(/ok\.json\.tmp/);
      expect(fs.statSync(tmp).isDirectory()).toBe(true);
      expect(fs.readFileSync(file)).toEqual(before);
      expect(store.get('d2')).toBeNull();
      expect(store.get('d1')).toMatchObject({ remoteProjectId: 'r1' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the 429 plan limit (doc 12 §8.2)', () => {
  const body = JSON.stringify({ detail: { error: 'arranger_project_limit_exceeded', message: 'Project limit reached for your Free plan (3). Delete a project to connect a new one.', limit: 3 } });

  it('parses the limit detail; a rate limit has none', () => {
    expect(parseArrangerLimit(body)).toEqual({ error: 'arranger_project_limit_exceeded', message: 'Project limit reached for your Free plan (3). Delete a project to connect a new one.', limit: 3 });
    expect(parseArrangerLimit(JSON.stringify({ detail: { error: 'arranger_storage_limit_exceeded' } }))).toMatchObject({ error: 'arranger_storage_limit_exceeded' });
    expect(parseArrangerLimit(JSON.stringify({ detail: 'slow down' }))).toBeNull();
    expect(parseArrangerLimit('not json')).toBeNull();
  });

  it('the core push words it, and says why a re-identified copy counts as a new project', () => {
    const d = parseArrangerLimit(body);
    expect(d && corePushLimitMessage(d, 'reidentified')).toBe('Project limit reached for your Free plan (3). Delete a project to connect a new one. This copy has its own identity now, so it counts as a new cloud project.');
  });
});
