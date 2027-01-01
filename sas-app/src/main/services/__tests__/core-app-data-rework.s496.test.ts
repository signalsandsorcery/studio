/**
 * @jest-environment node
 *
 * S-496 rework (mgmt's red team `reviews/s496-s6-red-team-2026-11-06.md`): B1 missing/pending, B2 the undo ledger,
 * S1 create-only side writes, S2 the close flush and dropped keys, S3 the tracker by path, S4 read-your-writes in
 * getAll and during retries, S6 track keys against read-model lag, S7 gesture groups and SEQ retries, N9 the two
 * allow-lists. Over the S6 fake in the core's real shapes (l2-package 95516b3).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));

import * as fs from 'fs';
import * as path from 'path';
import { FakeCoreS6, installFakeCoreS6, uninstallFakeCoreS6 } from './fixtures/core-s6-fake-core';
import { IDS, PROJECT_REF_ID } from './fixtures/core-s3-transcripts';
import {
  CORE_APP_DATA_METHODS,
  coreAppDataBeforeClose,
  coreAppDataClient,
  coreAppDataOnClose,
  coreAppDataOnEvent,
  pluginDataPath,
  sideDir,
  SideWriteTracker,
} from '../core-app-data';
import { CoreEntityDataWriter, GESTURE_IDLE_MS, readEntityData } from '../core-entity-data';
import { CORE_DATA_UNDO_LEDGER, ledgerEntryFor, undoClassForPanelKey } from '../core-data-undo-ledger';
import { makeCorePanelDataStorage, _trackProbeStats } from '../core-panel-data-storage';
import { deleteCoreSongLyrics, writeCoreSongLyrics, coreSongLyricsPath } from '../core-song-lyrics';
import { CORE_APP_DATA_WIRE_METHODS } from '../../../audio-engine/engine-mixins/scene-project-midi';
import { peekCoreDocumentStore } from '../core-document-runtime';
import { ToolRegistry } from '../tool-registry';
import { IntentLog } from '../intent-log';
import { CORE_ROUTED_TOOLS } from '../../tools/tool-core-classification';
import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';

let fake: FakeCoreS6;
const puts = (): Array<Record<string, unknown>> => fake.calls.filter((c) => c.method === 'entity.putData').map((c) => c.params);

function writer(): { w: CoreEntityDataWriter; notes: string[]; warns: string[] } {
  const notes: string[] = [];
  const warns: string[] = [];
  const w = new CoreEntityDataWriter({
    now: () => Date.now(),
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    notify: (m) => notes.push(m),
    warn: (m) => warns.push(m),
  });
  return { w, notes, warns };
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  fake = installFakeCoreS6(new FakeCoreS6());
  fake.forwardEventsTo(coreAppDataOnEvent);
});

afterEach(() => {
  coreAppDataOnClose();
  uninstallFakeCoreS6();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('B1: missing keys are asked for again, never read as absent; pending is honoured', () => {
  const target = { kind: 'scene' as const, id: IDS.verse };

  it('a key that did not fit the reply is fetched alone and returned', async () => {
    fake.data.set(`scene:${IDS.verse}\u0000@p/a`, { big: true });
    fake.data.set(`scene:${IDS.verse}\u0000@p/b`, 2);
    fake.missingTimes.set('@p/a', 1);
    const r = await readEntityData(null, target, ['@p/a', '@p/b']);
    expect(r).toEqual({ ok: true, data: { '@p/a': { big: true }, '@p/b': 2 } });
    const reads = fake.calls.filter((c) => c.method === 'entity.getData').map((c) => c.params.keys);
    expect(reads).toEqual([['@p/a', '@p/b'], ['@p/a']]);
  });

  it('a key that stays missing fails the read (the panel keeps its state); the storage throws', async () => {
    fake.data.set(`scene:${IDS.verse}\u0000@p/a`, 1);
    fake.missingTimes.set('@p/a', 99);
    const r = await readEntityData(null, target, ['@p/a']);
    expect(r).toMatchObject({ ok: false, errorCode: 'REPLY_TOO_LARGE', details: { missing: ['@p/a'] } });
    const storage = makeCorePanelDataStorage(writer().w);
    await expect(storage.get({ pluginId: '@p', actor: 'plugin:@p' }, { kind: 'scene', sceneId: IDS.verse }, 'a')).rejects.toThrow(/could not be read/);
  });

  it('a pending key (ref null until its put lands) reads as the accepted value, not as absent', async () => {
    fake.data.set(`scene:${IDS.verse}\u0000@p/a`, 'accepted');
    fake.pendingKeys.add('@p/a');
    expect(await readEntityData(null, target, ['@p/a'])).toEqual({ ok: true, data: { '@p/a': 'accepted' } });
  });
});

describe('B2: the undo ledger', () => {
  it('the consent D27 names is undo:false; prompts and backfill-ish names are undoable; track prefixes are ignored', () => {
    expect(undoClassForPanelKey('@signalsandsorcery/synthv', 'synthvLyricBibleConsent')).toBe(false);
    expect(undoClassForPanelKey('@sas/drum', `track:${IDS.bass}:groupUi`)).toBe(false);
    expect(undoClassForPanelKey('@sas/td', 'transitionDesigner:draft')).toBe(false);
    expect(undoClassForPanelKey('@sas/drum', 'prompt')).toBe(true);
    // S-639 B3: the host's preset record of a synth track is music (undone with the state it labels)
    expect(ledgerEntryFor(`track:${IDS.bass}:presetName`)).toEqual(expect.objectContaining({ name: 'presetName', undo: true }));
    expect(ledgerEntryFor(`track:${IDS.bass}:presetCategory`)).toEqual(expect.objectContaining({ name: 'presetCategory', undo: true }));
    expect(undoClassForPanelKey('@sas/drum', 'backfill')).toBe(true);
  });

  it('the storage sends the ledger class of the panel\'s own key (a hashed stored name keeps it)', async () => {
    jest.useFakeTimers();
    const { w } = writer();
    const storage = makeCorePanelDataStorage(w);
    const caller = { pluginId: '@signalsandsorcery/synthv', actor: 'plugin:synthv' };
    await storage.set(caller, { kind: 'project' }, 'synthvLyricBibleConsent', { answer: 'yes' });
    await storage.set(caller, { kind: 'project' }, 'synthvWords', ['la']);
    await jest.advanceTimersByTimeAsync(0);
    expect(puts().map((p) => [p.key, p.undo])).toEqual([
      ['@signalsandsorcery/synthv/synthvLyricBibleConsent', false],
      ['@signalsandsorcery/synthv/synthvWords', true],
    ]);
    // A view-state write never joins an undo step (no gesture group).
    expect(puts()[0]).not.toHaveProperty('group');
  });

  it('a class mismatch is warned and the write keeps the key\'s first class', async () => {
    jest.useFakeTimers();
    const { w, warns } = writer();
    w.put({ kind: 'project' }, '@p/k', 1, { undo: true });
    w.put({ kind: 'project' }, '@p/k', 2, { undo: false });
    await jest.advanceTimersByTimeAsync(1_000);
    expect(warns.some((m) => /undo class is fixed/.test(m))).toBe(true);
    expect(puts().map((p) => p.undo)).toEqual([true, true]);
  });

  it('guard (NB1): every key the panels, the SDK, recorder and mix-assets can pass to set*Data is in the ledger', () => {
    const root = path.resolve(__dirname, '../../../../..');
    const dirs = fs.readdirSync(root).filter((d) => /^sas-.*-plugin$|^sas-plugin-sdk$|^sas-recorder$|^sas-mix-assets$/.test(d));
    const found = new Map<string, string>(); // name -> where
    const add = (name: string, where: string): void => {
      if (name && !found.has(name)) found.set(name, where);
    };
    const files: string[] = [];
    const walk = (dir: string): void => {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name === 'node_modules' || e.name === 'dist' || e.name === '__tests__' || e.name.startsWith('.')) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\./.test(e.name)) files.push(p);
      }
    };
    for (const d of dirs) walk(path.join(root, d, 'src'));
    // Pass 1: every key constant across all the repos (a template constant may name one from another file).
    const raw = new Map<string, { value: string; template: boolean; where: string }>();
    const texts = files.map((f) => ({ f, text: fs.readFileSync(f, 'utf8'), where: path.relative(root, f) }));
    for (const { text, where } of texts) {
      for (const m of text.matchAll(/const ([A-Z][A-Z0-9_]*(?:KEY|SUFFIX)[A-Z0-9_]*)\s*=\s*(['"`])([^'"`]*)\2/g)) {
        raw.set(m[1] as string, { value: m[3] as string, template: m[2] === '`', where });
      }
    }
    const resolve = (v: string, depth = 0): string =>
      depth > 4 ? v : v.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (_x: string, id: string) => (raw.has(id) ? resolve(raw.get(id)!.value, depth + 1) : `<${id}>`));
    for (const [, c] of raw) {
      const v = (c.template ? resolve(c.value) : c.value).replace(/^:/, '');
      if (v && !v.includes('<') && !v.includes('${')) add(v, c.where);
    }
    for (const { text, where } of texts) {
      // (b) a literal name given to a key builder: trackDataKey(x, 'name'), keyFor(x, 'name'), keyOf(ctx, 'name')
      for (const m of text.matchAll(/\b(?:trackDataKey|keyFor|keyOf|readingKey|k)\([^,()]*,\s*'([^']+)'\)/g)) add(m[1] as string, where);
      // (c) template keys `track:${...}:name` (directly, or in a builder's body): the static suffix
      for (const m of text.matchAll(/`track:\$\{[^}]+\}:([A-Za-z0-9_.:-]+)`/g)) add(m[1] as string, where);
      // (d) a literal key passed straight to set*Data
      for (const m of text.matchAll(/set(?:Scene|Project)Data\??\.?\(\s*(?:[^,'"`()]+,\s*)?'([^']+)'/g)) add(m[1] as string, where);
    }
    expect(found.size).toBeGreaterThan(30); // the scan sees the panels (a broken scan must not pass)
    // Synth V is no longer a built-in (S-603) and its repo is not checked out in CI, so none of its keys is required
    // here; the ledger keeps classifying them for installs that still hold its rows.
    for (const must of ['chat.conversation.v1', 'chat.taskLedger', 'chat.preferences.v1', 'soundHistory', 'fill', 'prompt']) {
      expect(found.has(must)).toBe(true);
    }
    const unlisted = [...found].filter(([name]) => ledgerEntryFor(name) === null).map(([n, w]) => `${n} (${w})`);
    expect(unlisted).toEqual([]);
  });

  it('NB1 classes: bookkeeping is undo:false, the music is undoable', () => {
    for (const k of ['chat.conversation.v1', 'chat.taskLedger', 'chat.preferences.v1', 'synthvLyricContextDigest', 'synthvLyricChat', 'soundHistory', 'tom:groupSig', 'hat:groupSig', 'synthvSynced', 'synthvLyricBibleConsent', 'groupUi', 'transitionDesigner:draft']) {
      expect([k, undoClassForPanelKey('*', k)]).toEqual([k, false]);
      expect([k, undoClassForPanelKey('*', `track:${IDS.bass}:${k}`)]).toEqual([k, false]);
    }
    for (const k of ['prompt', 'synthvWords', 'synthvMelody', 'fill', 'fade', 'padConfig', 'bassVoice']) expect([k, undoClassForPanelKey('*', k)]).toEqual([k, true]);
    expect(CORE_DATA_UNDO_LEDGER.length).toBeGreaterThan(50);
  });
});

describe('S1: a create is never unchecked (ifSha: null = must not exist)', () => {
  it('two writers creating the same lyrics: the second is refused SIDE_CONFLICT', async () => {
    const doc = { version: 1, sections: [], spare: [] } as never;
    const first = await writeCoreSongLyrics('arr-1', doc, null);
    const second = await writeCoreSongLyrics('arr-1', doc, null);
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, errorCode: 'SIDE_CONFLICT' });
    expect(fake.calls.filter((c) => c.method === 'pluginData.put').map((c) => c.params.ifSha)).toEqual([null, null]);
  });

  it('the journal create sends ifSha null; an empty-journal race loses no append', async () => {
    const a = await coreAppDataClient().journalPut('a', { actor: 'app', ifSha: null });
    const b = await coreAppDataClient().journalPut('b', { actor: 'app', ifSha: null });
    expect(a.ok).toBe(true);
    expect(b).toMatchObject({ ok: false, errorCode: 'SIDE_CONFLICT' });
  });
});

describe('S3: the tracker matches path + sha', () => {
  it('A -> B -> A inside one commit: the third write is committed, the first two superseded', async () => {
    const t = new SideWriteTracker();
    const w1 = t.track('p', 'A');
    const w2 = t.track('p', 'B');
    const w3 = t.track('p', 'A');
    t.onSideFileChanged({ path: 'p', sha: 'A', committed: true });
    expect([await w1, await w2, await w3]).toEqual(['superseded', 'superseded', 'committed']);
    expect(t.size()).toBe(0);
  });

  it('a put then a delete before one commit: the null-sha event settles both', async () => {
    const t = new SideWriteTracker();
    const put = t.track('p', 'A');
    const del = t.track('p', null);
    t.onSideFileChanged({ path: 'p', sha: null, committed: true });
    expect([await put, await del]).toEqual(['superseded', 'committed']);
  });

  it('a write made after the announced bytes waits for its own commit', async () => {
    const t = new SideWriteTracker();
    const w1 = t.track('p', 'A');
    const w2 = t.track('p', 'B');
    t.onSideFileChanged({ path: 'p', sha: 'A', committed: true });
    expect(await w1).toBe('committed');
    expect(t.size()).toBe(1);
    t.onSideFileChanged({ path: 'p', sha: 'B', committed: true });
    expect(await w2).toBe('committed');
  });

  it('deleteCoreSongLyrics waits for its commit (the core announces the path with sha null)', async () => {
    await writeCoreSongLyrics('arr-2', { version: 1, sections: [], spare: [] } as never, null);
    fake.commit();
    const d = await deleteCoreSongLyrics('arr-2');
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    let settled = false;
    void d.data.durable.then(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(settled).toBe(false);
    fake.commit();
    expect(await d.data.durable).toBe('committed');
  });

  it('the side paths mirror the core\'s side_dir (plain, hashed, reserved)', () => {
    expect(sideDir('song')).toBe('song');
    expect(sideDir('sas:lyrics')).toMatch(/^h\.[0-9a-f]{32}$/);
    expect(sideDir('con')).toMatch(/^h\./);
    expect(sideDir('Song')).toMatch(/^h\./);
    expect(coreSongLyricsPath('arr-1')).toBe(pluginDataPath('sas:lyrics', 'arr-1', 'song'));
    expect(pluginDataPath('sas:lyrics', 'arr-1', 'song')).toMatch(/^plugin-data\/h\.[0-9a-f]{32}\/arrangement\/arr-1\/song\.json$/);
  });
});

describe('S2: the close flush', () => {
  it('cuts a busy-retry sleep short so the last try lands inside the bound', async () => {
    jest.useFakeTimers();
    const { w } = writer();
    const storage = makeCorePanelDataStorage(w);
    let calls = 0;
    jest.spyOn(fake, 'coreEntityPutData').mockImplementation(async () => {
      calls++;
      return calls === 1 ? { ok: false, errorCode: 'ENGINE_BUSY', error: 'busy', details: { retryable: true } } : { ok: true, data: { seq: 9, ref: 'data/x.json', scope: [] } };
    });
    await storage.set({ pluginId: '@p', actor: 'plugin:@p' }, { kind: 'project' }, 'k', 1);
    await jest.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1); // sleeping 2 s before its retry
    const flushing = coreAppDataBeforeClose(1_000);
    await jest.advanceTimersByTimeAsync(10);
    await flushing;
    expect(calls).toBe(2);
  });

  it('a write that never answers does not hold the close past the bound', async () => {
    jest.useFakeTimers();
    const { w } = writer();
    makeCorePanelDataStorage(w);
    fake.holdPutData = new Promise<void>(() => undefined);
    w.put({ kind: 'project' }, '@p/k', 1);
    await jest.advanceTimersByTimeAsync(0);
    let done = false;
    void coreAppDataBeforeClose(1_000)!.then(() => {
      done = true;
    });
    await jest.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    await jest.advanceTimersByTimeAsync(2);
    expect(done).toBe(true);
  });
});

describe('S4: read-your-writes in getAll and during retries', () => {
  it('getAll includes a key that is answered, while the document held does not show it yet', async () => {
    const { w } = writer();
    const storage = makeCorePanelDataStorage(w);
    const caller = { pluginId: '@p/a', actor: 'plugin:@p/a' };
    const scope = { kind: 'scene' as const, sceneId: IDS.verse };
    await peekCoreDocumentStore()!.whenAtLeast(0);
    const store = peekCoreDocumentStore()!;
    jest.spyOn(store, 'getDocument').mockReturnValue(store.getDocument());
    await storage.set(caller, scope, 'answered', 'kept');
    await w.drain();
    expect(await storage.getAll(caller, scope)).toEqual({ answered: 'kept' });
  });

  it('getAll includes a key set moments ago (still in the writer), and a value sleeping in a busy retry', async () => {
    jest.useFakeTimers();
    const { w } = writer();
    const storage = makeCorePanelDataStorage(w);
    jest.spyOn(fake, 'coreEntityPutData').mockResolvedValue({ ok: false, errorCode: 'ENGINE_BUSY', error: 'busy', details: { retryable: true } });
    const caller = { pluginId: '@p', actor: 'plugin:@p' };
    await storage.set(caller, { kind: 'scene', sceneId: IDS.verse }, 'fresh', 'new');
    await jest.advanceTimersByTimeAsync(0); // in flight, then sleeping in its retry
    expect(await storage.get(caller, { kind: 'scene', sceneId: IDS.verse }, 'fresh')).toBe('new');
    expect(await storage.getAll(caller, { kind: 'scene', sceneId: IDS.verse })).toEqual({ fresh: 'new' });
  });
});

describe('S6: a track key never lands by read-model lag', () => {
  it('a track the core inserted but the held document lacks: the document is re-read, the key goes to the track', async () => {
    jest.useFakeTimers();
    const { w } = writer();
    const storage = makeCorePanelDataStorage(w);
    const newTrack = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
    const decks = fake.project.decks as Array<{ scenes: Array<{ tracks: Array<Record<string, unknown>> }> }>;
    const verse = decks[0]!.scenes[0]!;
    verse.tracks.push({ ...verse.tracks[0], id: newTrack, name: 'New', clipId: 'cccccccc-cccc-4ccc-8ccc-cccccccccc99', data: {}, meta: {} });
    // The held document does not have it yet (no event published).
    expect(peekCoreDocumentStore()?.getDocument()?.project.decks[0]?.scenes[0]?.tracks.some((t) => t.id === newTrack)).toBe(false);
    await storage.set({ pluginId: '@sas/bass', actor: 'plugin:@sas/bass' }, { kind: 'scene', sceneId: IDS.verse }, `track:${newTrack}:bassVoice`, { v: 1 });
    await jest.advanceTimersByTimeAsync(0);
    expect(puts()[0]).toMatchObject({ target: { kind: 'track', id: newTrack }, key: '@sas/bass/bassVoice' });
  });

  it('an id the core does not hold as a track (an alt-group id) stays on the scene (D27)', async () => {
    jest.useFakeTimers();
    const { w } = writer();
    const storage = makeCorePanelDataStorage(w);
    const groupId = '99999999-9999-4999-8999-999999999999';
    await storage.set({ pluginId: '@sas/drum', actor: 'plugin:@sas/drum' }, { kind: 'scene', sceneId: IDS.verse }, `track:${groupId}:groupUi`, { collapsed: true });
    await jest.advanceTimersByTimeAsync(0);
    expect(puts()[0]).toMatchObject({ target: { kind: 'scene', id: IDS.verse }, undo: false });
  });
});

describe('S7: gesture groups and SEQ retries', () => {
  it('a burst of undoable writes from one panel shares one gesture group; an idle gap starts a new one', async () => {
    jest.useFakeTimers();
    const { w } = writer();
    w.put({ kind: 'project' }, '@p/a', 1, { actor: 'plugin:@p' });
    w.put({ kind: 'project' }, '@p/b', 1, { actor: 'plugin:@p' });
    await jest.advanceTimersByTimeAsync(GESTURE_IDLE_MS + 100);
    w.put({ kind: 'project' }, '@p/c', 1, { actor: 'plugin:@p' });
    await jest.advanceTimersByTimeAsync(0);
    const groups = puts().map((p) => p.group);
    expect(groups[0]).toBeDefined();
    expect(groups[0]).toBe(groups[1]);
    expect(groups[2]).not.toBe(groups[0]);
    // An agent run's plan group is kept.
    w.put({ kind: 'project' }, '@p/d', 1, { actor: 'agent:r', group: 'plan:r' });
    await jest.advanceTimersByTimeAsync(0);
    expect(puts()[3]?.group).toBe('plan:r');
  });

  it('set_musical_context survives three data-only SEQ_CONFLICTs (re-reading each time)', async () => {
    const registry = ToolRegistry.getInstance();
    IntentLog.resetForTests();
    registry.clear();
    for (const name of CORE_ROUTED_TOOLS) {
      registry.register({ name, description: name, inputSchema: { type: 'object', properties: {}, required: [] }, handler: async (): Promise<OperationResult> => { throw new Error('legacy ran'); } } as ToolDefinition);
    }
    let bumps = 3;
    const bump = (): void => {
      fake.seq++;
      if (--bumps > 0) fake.onNextSubmit = bump;
    };
    fake.onNextSubmit = bump;
    const r = await registry.execute('set_musical_context', { bpm: 97 }, { provenance: 'user' });
    expect(r.success).toBe(true);
    expect(fake.calls.filter((c) => c.method === 'intent.submit')).toHaveLength(4);
    registry.clear();
  });
});

describe('S-497 r2: projectRef', () => {
  it('a write whose call started on another core project is refused; nothing is sent', async () => {
    jest.useFakeTimers();
    const { w } = writer();
    const storage = makeCorePanelDataStorage(w);
    await expect(storage.set({ pluginId: '@p', actor: 'plugin:@p', projectRef: 'core:/elsewhere/Other.sasproject' }, { kind: 'project' }, 'k', 1)).rejects.toThrow(/PROJECT_CHANGED/);
    await expect(storage.delete({ pluginId: '@p', actor: 'plugin:@p', projectRef: 'core:/elsewhere/Other.sasproject' }, { kind: 'project' }, 'k')).rejects.toThrow(/PROJECT_CHANGED/);
    await storage.set({ pluginId: '@p', actor: 'plugin:@p', projectRef: PROJECT_REF_ID }, { kind: 'project' }, 'k', 1);
    await jest.advanceTimersByTimeAsync(0);
    expect(puts().map((p) => p.value)).toEqual([1]);
  });
});

describe('NS1: a stored class that differs from the ledger', () => {
  it('the write is retried once with the stored class, which the key keeps; no toast, one warning', async () => {
    jest.useFakeTimers();
    const { w, notes, warns } = writer();
    fake.undoClass.set('project\u0000@p/k', false); // written by an older ledger as undo:false
    w.put({ kind: 'project' }, '@p/k', 1, { undo: true });
    await jest.advanceTimersByTimeAsync(0);
    w.put({ kind: 'project' }, '@p/k', 2, { undo: true });
    await jest.advanceTimersByTimeAsync(1_000);
    expect(puts().map((p) => [p.value, p.undo])).toEqual([[1, true], [1, false], [2, false]]);
    expect(notes).toEqual([]);
    expect(warns.filter((m) => /stores it as undo:false/.test(m))).toHaveLength(1);
  });

  it('the fake refuses a delete of the other class too (as apply.rs does)', async () => {
    fake.undoClass.set('project\u0000@p/k', false);
    const r = await fake.coreEntityPutData({ target: { kind: 'project' }, key: '@p/k', value: null, undo: true, actor: 'app' });
    expect(r).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS', details: { pointer: '/undo' } });
  });
});

describe('NS4: an unknown track id costs one targeted read, not a snapshot per write', () => {
  it('repeated group-UI writes with the scene\'s tracks unchanged probe once; no snapshot is read', async () => {
    jest.useFakeTimers();
    const { w } = writer();
    const storage = makeCorePanelDataStorage(w);
    const groupId = '99999999-9999-4999-8999-999999999990';
    const before = _trackProbeStats.probes;
    const snap = jest.spyOn(fake, 'projectClient');
    for (let i = 0; i < 5; i++) {
      await storage.set({ pluginId: '@sas/drum', actor: 'plugin:@sas/drum' }, { kind: 'scene', sceneId: IDS.verse }, `track:${groupId}:groupUi`, { collapsed: i % 2 === 0 });
    }
    expect(_trackProbeStats.probes - before).toBe(1);
    expect(snap).not.toHaveBeenCalled();
    const probes = fake.calls.filter((c) => c.method === 'entity.getData' && (c.params.target as Record<string, unknown>).kind === 'track');
    expect(probes).toHaveLength(1);
  });
});

describe('N9: the two allow-lists are the same', () => {
  it('core-app-data.ts and the engine mixin forward exactly the same methods', () => {
    expect([...CORE_APP_DATA_WIRE_METHODS].sort()).toEqual([...CORE_APP_DATA_METHODS].sort());
  });
});
