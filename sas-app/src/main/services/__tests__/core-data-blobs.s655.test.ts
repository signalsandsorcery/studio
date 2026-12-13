/**
 * S-655: a Surge panel's sound history (12 whole instrument states, about 300 KB of base64 each, in ONE value
 * `track:<id>:soundHistory`) outgrew D27's 1 MiB per value on core projects (output.log: MODEL_LIMIT_EXCEEDED count
 * 3,435,981). The core entity-data writer now puts each large base64 field as its own `data/` blob and the reader puts
 * it back (core-data-blobs.ts). Over the S6 fake core, which keeps D27's cap, its `blobs` scan, `BLOB_MISSING` on an
 * unknown path, and a GC model (document + kept log lines).
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));

import { randomBytes } from 'crypto';
import { FakeCoreS6, installFakeCoreS6, uninstallFakeCoreS6 } from './fixtures/core-s6-fake-core';
import { IDS } from './fixtures/core-s3-transcripts';
import { coreAppDataOnClose, coreAppDataOnEvent, DATA_REF } from '../core-app-data';
import { makeCorePanelDataStorage, type PanelDataStorage } from '../core-panel-data-storage';
import { CoreEntityDataWriter } from '../core-entity-data';
import {
  BLOB_CHUNK_CHARS,
  OFFLOAD_FIELD_BYTES,
  OFFLOAD_VALUE_BYTES,
  _clearBlobCacheForTests,
  isBlobMarker,
  offloadLargeFields,
  rehydrateValues,
} from '../core-data-blobs';
import { setCoreProjectClosing } from '../core-project-state';

type Json = Record<string, unknown>;

const SYNTH = '@signalsandsorcery/synth-generator';
const caller = { pluginId: SYNTH, actor: `plugin:${SYNTH}` };
const scope = { kind: 'scene' as const, sceneId: IDS.verse };
const HISTORY_KEY = `track:${IDS.bass}:soundHistory`;
const STORED_KEY = `${SYNTH}/soundHistory`;
const CAP = 12;

let fake: FakeCoreS6;
let notes: string[];

/** A Surge-sized state: 300,000 characters of standard base64. */
function surgeState(): string {
  return randomBytes(225_000).toString('base64');
}

function makeWriter(): CoreEntityDataWriter {
  let t = 0;
  return new CoreEntityDataWriter({
    // Each call is a second later: no per-key debounce wait between the shuffles.
    now: () => (t += 1_000),
    setTimer: (fn) => {
      setTimeout(fn, 0);
      return 0;
    },
    clearTimer: () => undefined,
    notify: (m) => notes.push(m),
    warn: () => undefined,
  });
}

interface Entry {
  descriptor: { state: string; stateType: 'valuetree' };
  label: string;
  favorite?: boolean;
}
interface History {
  entries: Entry[];
  cursor: number;
}

/** The SDK hook's record(): append, cap at 12 (oldest non-favourite out), cursor at the end. */
function record(h: History, state: string, label: string): History {
  const entries = [...h.entries, { descriptor: { state, stateType: 'valuetree' as const }, label }];
  while (entries.length > CAP) entries.splice(entries.findIndex((e) => !e.favorite), 1);
  return { entries, cursor: entries.length - 1 };
}

function putCalls(): Json[] {
  return fake.calls.filter((c) => c.method === 'entity.putData').map((c) => c.params);
}

function trackEntry(): Json {
  const t = (fake.project.decks as Array<{ scenes: Json[] }>).flatMap((d) => d.scenes).flatMap((s) => s.tracks as Json[]).find((x) => x.id === IDS.bass) as Json;
  return (t.data as Json)[STORED_KEY] as Json;
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  fake = installFakeCoreS6(new FakeCoreS6());
  fake.forwardEventsTo(coreAppDataOnEvent);
  notes = [];
  _clearBlobCacheForTests();
});

afterEach(() => {
  coreAppDataOnClose();
  setCoreProjectClosing(false);
  uninstallFakeCoreS6();
  jest.restoreAllMocks();
});

describe('S-655 sound history on a core project', () => {
  it('20 shuffles of 300 KB states persist, survive GC, reopen whole, and a restore gets the right state', async () => {
    const w = makeWriter();
    const storage = makeCorePanelDataStorage(w);
    const states: string[] = [];
    let h: History = { entries: [], cursor: -1 };
    for (let i = 0; i < 20; i++) {
      const s = surgeState();
      states.push(s);
      h = record(h, s, `Shuffle ${i + 1}`);
      await storage.set(caller, scope, HISTORY_KEY, h);
      await w.drain();
    }
    // The inline value would be over the core's cap (what output.log refused) ...
    expect(Buffer.byteLength(JSON.stringify(h))).toBeGreaterThan(1 << 20);
    // ... and every write was accepted: no "could not be saved" notice, every sent value under 1 MiB.
    expect(notes).toEqual([]);
    expect(putCalls()).toHaveLength(20);
    for (const p of putCalls()) expect(Buffer.byteLength(JSON.stringify(p.value))).toBeLessThan(1 << 20);
    // The entry names its 12 state blobs (the core's scan), and the sent value is the markers, not the states.
    const entry = trackEntry();
    expect(entry.blobs).toHaveLength(CAP);
    const sent = putCalls()[19]?.value as History;
    expect(isBlobMarker(sent.entries[0]?.descriptor.state)).toBe(true);
    expect(sent.entries.map((e) => e.label)).toEqual(h.entries.map((e) => e.label));

    // GC (document + kept log): nothing the current value names is trashed.
    fake.gc();
    for (const b of entry.blobs as string[]) expect(fake.store.has(b)).toBe(true);

    // Reopen: a fresh writer and storage, the app's blob cache empty; the history reads back byte for byte.
    w.reset();
    _clearBlobCacheForTests();
    const reopened: PanelDataStorage = makeCorePanelDataStorage(makeWriter());
    const back = (await reopened.get(caller, scope, HISTORY_KEY)) as History;
    expect(back).toEqual(h);
    expect(fake.calls.some((c) => c.method === 'data.get')).toBe(true);

    // Restore the 4th kept entry (the 12 kept are shuffles 9..20): the state handed to the instrument is shuffle 12's.
    const applied: string[] = [];
    const setPluginState = (s: string): void => {
      applied.push(s);
    };
    setPluginState(back.entries[3]?.descriptor.state as string);
    expect(applied[0]).toBe(states[11]);
    expect(back.entries[3]?.label).toBe('Shuffle 12');
  });

  it('a value at most 256 KiB is stored inline, unchanged (no data.put)', async () => {
    const w = makeWriter();
    const storage = makeCorePanelDataStorage(w);
    const h = record({ entries: [], cursor: -1 }, randomBytes(150_000).toString('base64'), 'One');
    expect(Buffer.byteLength(JSON.stringify(h))).toBeLessThanOrEqual(OFFLOAD_VALUE_BYTES);
    await storage.set(caller, scope, HISTORY_KEY, h);
    await w.drain();
    expect(fake.calls.filter((c) => c.method === 'data.put')).toEqual([]);
    expect(putCalls()[0]?.value).toEqual(h);
    expect(trackEntry().blobs).toEqual([]);
    expect(await storage.get(caller, scope, HISTORY_KEY)).toEqual(h);
  });

  it('a long string that is not base64 stays inline (it may hold uuids a copy remaps)', async () => {
    const text = `${IDS.lead} `.repeat(Math.ceil((OFFLOAD_VALUE_BYTES + 10) / 37));
    const r = await offloadLargeFields({ notes: text }, { dataPut: () => Promise.reject(new Error('no put')), dataGet: () => Promise.reject(new Error('no get')) });
    expect(r).toEqual({ ok: true, data: { notes: text } });
  });

  it('an old inline value (written before S-655) reads back as it was', async () => {
    const h = record(record(record({ entries: [], cursor: -1 }, surgeState(), 'A'), surgeState(), 'B'), surgeState(), 'C');
    fake.data.set(`track:${IDS.bass}\u0000${STORED_KEY}`, h);
    const storage = makeCorePanelDataStorage(makeWriter());
    expect(await storage.get(caller, scope, HISTORY_KEY)).toEqual(h);
    expect(fake.calls.some((c) => c.method === 'data.get')).toBe(false);
  });

  it('a blob the package does not hold is a refusal in words, never an empty history', async () => {
    const w = makeWriter();
    const storage = makeCorePanelDataStorage(w);
    let h: History = { entries: [], cursor: -1 };
    for (let i = 0; i < 4; i++) h = record(h, surgeState(), `S${i}`);
    await storage.set(caller, scope, HISTORY_KEY, h);
    await w.drain();
    const lost = (trackEntry().blobs as string[])[1] as string;
    fake.store.delete(lost);
    _clearBlobCacheForTests();
    await expect(storage.get(caller, scope, HISTORY_KEY)).rejects.toThrow(/BLOB_MISSING: A saved panel value names a stored part \(data\/[0-9a-f]{64}\.json\) that this project does not hold/);
    await expect(storage.getAll(caller, scope)).rejects.toThrow(/BLOB_MISSING/);
  });

  it('undo: a previous value still reads after GC (its log line keeps its blobs); a copy shares the blobs', async () => {
    const w = makeWriter();
    const storage = makeCorePanelDataStorage(w);
    let h: History = { entries: [], cursor: -1 };
    const versions: History[] = [];
    for (let i = 0; i < 14; i++) {
      h = record(h, surgeState(), `S${i}`);
      versions.push(h);
      await storage.set(caller, scope, HISTORY_KEY, h);
      await w.drain();
    }
    // The core's undo sets the key back to the previous line's entry (ref + blobs): model it on the fake.
    const prevSent = putCalls()[12]?.value;
    const prevLine = fake.dataLog[12] as { ref: string; blobs: string[] };
    fake.data.set(`track:${IDS.bass}\u0000${STORED_KEY}`, JSON.parse(JSON.stringify(prevSent)) as unknown);
    fake.gc();
    for (const b of prevLine.blobs) expect(fake.store.has(b)).toBe(true);
    _clearBlobCacheForTests();
    expect(await storage.get(caller, scope, HISTORY_KEY)).toEqual(versions[12]);

    // A scene.duplicate copy (D27 façade copy) of the latest entry: the copied entry names the same blobs, so GC keeps them for the copy
    // even after the source's key is deleted and the log is compacted away.
    const copy = trackEntry();
    const t2 = IDS.lead;
    const lead = (fake.project.decks as Array<{ scenes: Json[] }>).flatMap((d) => d.scenes).flatMap((s) => s.tracks as Json[]).find((x) => x.id === t2) as Json;
    lead.data = { ...((lead.data as Json) ?? {}), [STORED_KEY]: copy };
    fake.data.set(`track:${t2}\u0000${STORED_KEY}`, fake.store.get(copy.ref as string));
    await storage.delete(caller, scope, HISTORY_KEY);
    await w.drain();
    fake.gc({ keepLog: false });
    for (const b of copy.blobs as string[]) expect(fake.store.has(b)).toBe(true);
    _clearBlobCacheForTests();
    expect(await storage.get(caller, scope, `track:${t2}:soundHistory`)).toEqual(versions[13]);
  });

  it('a field over one blob is split into parts and joined back; equal states share one blob', async () => {
    const big = randomBytes(1_600_000).toString('base64');
    const same = surgeState();
    const put: string[] = [];
    const store = new Map<string, unknown>();
    const port = {
      dataPut: async (v: unknown) => {
        put.push(String(v));
        const ref = `data/${String(store.size).padStart(64, '0')}.json`;
        store.set(ref, v);
        return { ok: true as const, data: { ref, blobs: [] } };
      },
      dataGet: async (refs: readonly string[]) => ({ ok: true as const, data: { values: Object.fromEntries(refs.map((r) => [r, store.get(r)])), missing: [] } }),
    };
    const r = await offloadLargeFields({ a: big, b: [same, same] }, port);
    expect(r.ok).toBe(true);
    const v = (r as { ok: true; data: Json }).data;
    const parts = (v.a as { $blob: string[] }).$blob;
    expect(parts).toHaveLength(Math.ceil(big.length / BLOB_CHUNK_CHARS));
    for (const p of parts) expect(DATA_REF.test(p)).toBe(true);
    expect(put.filter((s) => s === same)).toHaveLength(1);
    _clearBlobCacheForTests();
    expect(await rehydrateValues({ k: v }, port)).toEqual({ ok: true, data: { k: { a: big, b: [same, same] } } });
    expect(OFFLOAD_FIELD_BYTES).toBe(64 * 1024);
  });

  it('a busy data.put is retried by the writer, then the history lands', async () => {
    const w = makeWriter();
    const storage = makeCorePanelDataStorage(w);
    let h: History = { entries: [], cursor: -1 };
    for (let i = 0; i < 4; i++) h = record(h, surgeState(), `S${i}`);
    fake.failNextAppData = { method: 'data.put', errorCode: 'ENGINE_BUSY', error: 'busy', details: { retryable: true } };
    await storage.set(caller, scope, HISTORY_KEY, h);
    await w.drain();
    expect(notes).toEqual([]);
    expect(putCalls()).toHaveLength(1);
    _clearBlobCacheForTests();
    expect(await storage.get(caller, scope, HISTORY_KEY)).toEqual(h);
  });

  it('a caller\'s look-alike object is escaped as {$lit} on write and comes back as it was written', async () => {
    const ref = `data/${'b'.repeat(64)}.json`;
    const lookalike = { $blob: ref, enc: 'base64' };
    const literal = { $lit: { $blob: [ref], enc: 'base64' } };
    const small = { a: lookalike, list: [literal, { $lit: 7 }], plain: { $blob: 'x' } };
    // D27: a value may name only a data/ path the package holds (else BLOB_MISSING), so the look-alike names a real one.
    fake.store.set(ref, 'not the caller\'s object');
    const w = makeWriter();
    const storage = makeCorePanelDataStorage(w);
    await storage.set(caller, scope, HISTORY_KEY, small);
    await w.drain();
    const sent = putCalls()[0]?.value as Json;
    expect(sent.a).toEqual({ $lit: lookalike });
    expect(sent.list).toEqual([{ $lit: { $lit: { $lit: { $blob: [ref], enc: 'base64' } } } }, { $lit: { $lit: 7 } }]);
    expect(sent.plain).toEqual({ $blob: 'x' });
    expect(notes).toEqual([]);
    expect(fake.calls.some((c) => c.method === 'data.put' || c.method === 'data.get')).toBe(false);
    _clearBlobCacheForTests();
    expect(await storage.get(caller, scope, HISTORY_KEY)).toEqual(small);
    expect(fake.calls.some((c) => c.method === 'data.get')).toBe(false);

    // In a large value: real markers (offloaded states) and an escaped look-alike side by side.
    let h: History = { entries: [], cursor: -1 };
    for (let i = 0; i < 3; i++) h = record(h, surgeState(), `S${i}`);
    const big = { ...h, note: lookalike };
    await storage.set(caller, scope, HISTORY_KEY, big);
    await w.drain();
    const sentBig = putCalls()[1]?.value as Json;
    expect(sentBig.note).toEqual({ $lit: lookalike });
    expect(isBlobMarker((sentBig.entries as Entry[])[0]?.descriptor.state)).toBe(true);
    _clearBlobCacheForTests();
    expect(await storage.get(caller, scope, HISTORY_KEY)).toEqual(big);
  });

  it('only an exact marker is read as one', () => {
    const ref = `data/${'a'.repeat(64)}.json`;
    expect(isBlobMarker({ $blob: ref, enc: 'base64' })).toBe(true);
    expect(isBlobMarker({ $blob: [ref, ref], enc: 'base64' })).toBe(true);
    expect(isBlobMarker({ $blob: ref, enc: 'base64', x: 1 })).toBe(false);
    expect(isBlobMarker({ $blob: 'audio/x.wav', enc: 'base64' })).toBe(false);
    expect(isBlobMarker({ $blob: [], enc: 'base64' })).toBe(false);
    expect(isBlobMarker({ $blob: ref, enc: 'utf8' })).toBe(false);
  });
});
