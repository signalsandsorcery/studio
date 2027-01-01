/**
 * @jest-environment node
 *
 * S-516: app-side follow-ups for projects of the engine core (core `l2-package` 7a2b00e, `s506-aclip` 06a3e84 N-c,
 * `parity-1` acc3950):
 *   1. D23: `app.sasDeckCloneRestore` and `app.sasDeckCloneConverted` are core-reserved meta, like `app.sasDeckClone`;
 *   3. the notices' words (setAside, audioSourceMissing, checkpointFailed, clipOverBudget, audioClipHeaderMismatch,
 *      deckClonesConverted);
 *   4. `intent.log`'s `intent.skipped` placeholders read without breaking the page, never an undo target;
 *   5. KI-7: arrangements listed by `project.snapshot`, and created with `intent.submit arrangement.insert`;
 *   6. the set-aside edits in `trash/`, counted read-only.
 * Pure, or against the S4 fake core (no engine, no DB).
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
import { validateDoc } from '@signalsandsorcery/arranger-contract';
import { CORE_RESERVED_META_KEYS, isCoreReservedMetaKey, metaPatchIntent } from '../core-meta';
import {
  convertedSceneName,
  noticeBanner,
  openNoticeBanners,
  READ_ONLY_NOTICE_KINDS,
  stickyBanner,
  withConvertedSceneNames,
} from '../core-project-notices';
import { INTENT_SKIPPED, parseLogReply } from '../core-intents';
import { isSetAsideTail, readCoreSetAside, setAsideText, summarizeSetAside, trashOriginal } from '../core-trash';
import { parseCoreSnapshot, coreScenes } from '../core-document';
import { IDS } from './fixtures/core-s3-transcripts';
import { FakeCore, installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import type { CoreProjectClient } from '../core-project-client';
import type { BridgeResult } from '../../../audio-engine/bridge-interface';
import { activeCoreDocument } from '../core-document-runtime';
import {
  _setCoreArrangementListingForTests,
  coreProjectArrangementId,
  createCoreArrangement,
} from '../core-arrangement-doc';
import { CORE_ARRANGEMENT_TOOL_HANDLERS } from '../../tools/core/core-arrangement-handlers';
import { _setCoreTransportEngineForTests } from '../core-arrangement-transport';
import { FakeCoreTransport } from './fixtures/core-s522-fake-transport';
import { classifyToolForCore } from '../../tools/tool-core-classification';

const SCENE = '11111111-1111-4111-8111-111111111111';
const SAVED = 'trash/intents.jsonl.tail-4-9.1762500000';

// ---------------------------------------------------------------------------------------------------------------

describe('1. D23: the deck meta the core owns', () => {
  it.each(['app.sasDeckClone', 'app.sasDeckCloneRestore', 'app.sasDeckCloneConverted'])('%s is listed, never written nor cleared', (key) => {
    expect(CORE_RESERVED_META_KEYS).toContain(key);
    expect(isCoreReservedMetaKey(key)).toBe(true);
    const set = metaPatchIntent({ kind: 'scene', id: SCENE }, { [key]: { x: 1 } });
    expect(set.ok).toBe(false);
    if (!set.ok) expect(set.pointer).toBe(`/set/${key}`);
    expect(metaPatchIntent({ kind: 'scene', id: SCENE }, { [key]: null }).ok).toBe(false);
    const rm = metaPatchIntent({ kind: 'scene', id: SCENE }, {}, [key]);
    expect(rm.ok).toBe(false);
    if (!rm.ok) expect(rm.pointer).toBe('/remove');
  });

  it('an app key beside them still writes', () => {
    expect(metaPatchIntent({ kind: 'scene', id: SCENE }, { 'app.color': '#fff', 'app.genre': 'house' }).ok).toBe(true);
    expect(isCoreReservedMetaKey('app.sasDeckCloneX')).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('3. the notices, in the user\'s words', () => {
  it('setAside: the skip form counts the edits; the stop form says from one point on; saved or not', () => {
    expect(noticeBanner({ kind: 'setAside', seq: 4, saved: SAVED, why: 'w', skipped: [4, 6, 9] })).toEqual({
      severity: 'warning',
      title: 'Some edits set aside',
      message: "3 edits from the last session could not be restored on open and were set aside; the rest were kept. They are kept in the project's trash until you empty it. Once the file is there again, \"Bring back set-aside edits...\" in the project menu puts them back.",
      sticky: false,
    });
    expect(noticeBanner({ kind: 'setAside', seq: 4, saved: null, why: 'w', skipped: [4] })?.message).toBe(
      '1 edit from the last session could not be restored on open and was set aside; the rest were kept. Nothing was removed from the project: put the file back and reopen it to restore them.'
    );
    expect(noticeBanner({ kind: 'setAside', seq: 4, why: 'seq 4 where 3 was due', saved: SAVED })?.message).toMatch(/from one point on/);
  });

  it('audioSourceMissing: the new shape {ref, seq, skipped: [{seq, why}], saved}; a hash ref is not shown', () => {
    const b = noticeBanner({ kind: 'audioSourceMissing', ref: 'audio/Pad.wav', seq: 4, skipped: [{ seq: 4, why: 'names the missing file' }], saved: SAVED });
    expect(b).toEqual({
      severity: 'warning',
      title: 'Audio file missing',
      message: "An audio file this project uses is missing on disk (Pad.wav), so 1 edit that uses it was set aside. They are kept in the project's trash until you empty it. Once the file is there again, \"Bring back set-aside edits...\" in the project menu puts them back.",
      sticky: false,
    });
    const hash = 'a'.repeat(64);
    expect(noticeBanner({ kind: 'audioSourceMissing', ref: `audio/${hash}.wav`, seq: 4, skipped: [], saved: null })?.message).toBe(
      'An audio file this project uses is missing on disk, so the edits from the first one that uses it on were set aside. Nothing was removed from the project: put the file back and reopen it to restore them.'
    );
    // The tail-stop form {ref, seq, why}.
    expect(noticeBanner({ kind: 'audioSourceMissing', ref: 'audio/Pad.wav', seq: 4, why: 'w' })?.message).toMatch(/from the first one that uses it on/);
  });

  it('checkpointFailed: a read-only open, sticky, its why; cleared with the read-only notices', () => {
    const b = noticeBanner({ kind: 'checkpointFailed', why: 'No space left on device' });
    expect(b).toMatchObject({ severity: 'error', title: 'Opened read-only', sticky: true });
    expect(b?.message).toMatch(/\(No space left on device\)\. It opened read-only so nothing is lost/);
    expect(READ_ONLY_NOTICE_KINDS.has('checkpointFailed')).toBe(true);
    expect(stickyBanner('readOnly', 'checkpointFailed', [{ kind: 'checkpointFailed', why: 'x' }])?.message).toMatch(/set them aside/);
  });

  it('clipOverBudget: the silent clips and the budget; an empty set says nothing', () => {
    expect(noticeBanner({ kind: 'clipOverBudget', clipIds: ['a', 'b'], unwiredBytes: 9, budget: 256 * 1024 * 1024 })).toEqual({
      severity: 'warning',
      title: 'Some audio clips are silent',
      message: "2 audio clips won't play live: the project's audio is over the playback memory budget (256 MB). Renders and bounces still include them.",
      sticky: false,
    });
    expect(noticeBanner({ kind: 'clipOverBudget', clipIds: [], unwiredBytes: 0, budget: 1 })).toBeNull();
  });

  it('audioClipHeaderMismatch: rate and frames each say what differs', () => {
    expect(noticeBanner({ kind: 'audioClipHeaderMismatch', clipId: 'c', field: 'rate', stored: 44100, found: 48000 })?.message).toBe(
      "An audio clip is silent: its file's sample rate (48000 Hz) is not the one the clip was made with (44100 Hz). It stays silent rather than play out of time."
    );
    expect(noticeBanner({ kind: 'audioClipHeaderMismatch', clipId: 'c', field: 'frames', stored: 100, found: 50 })?.message).toBe(
      'An audio clip is silent: its file is shorter than the clip (50 of 100 sample frames). It stays silent rather than play out of place.'
    );
    expect(noticeBanner({ kind: 'audioClipHeaderMismatch', clipId: 'c', field: 'other', stored: 1, found: 2 })?.title).toBe('An audio clip is silent');
  });

  it('deckClonesConverted: "<source> (deck)" was kept as a scene; the session names it from the document', () => {
    expect(convertedSceneName('perf_Verse')).toBe('Verse (deck)');
    expect(convertedSceneName('Verse (deck 2)')).toBe('Verse (deck 2)');
    const n = { kind: 'deckClonesConverted', sceneIds: [SCENE], why: 'w' };
    expect(noticeBanner(n)?.message).toBe('A performance-deck copy was kept as a scene because an arrangement uses it.');
    const named = withConvertedSceneNames(n, (id) => (id === SCENE ? 'perf_Chorus' : null));
    expect(named.names).toEqual(['Chorus (deck)']);
    expect(noticeBanner(named)).toEqual({ severity: 'info', title: 'Deck copy kept as a scene', message: '"Chorus (deck)" was kept as a scene because an arrangement uses it.', sticky: false });
    expect(noticeBanner({ ...n, names: ['A (deck)', 'B (deck)'] })?.message).toBe('"A (deck)", "B (deck)" were kept as scenes because an arrangement uses them.');
    // Other kinds, and a notice the lookup cannot name, are unchanged.
    expect(withConvertedSceneNames({ kind: 'repaired' }, () => 'x')).toEqual({ kind: 'repaired' });
    expect(noticeBanner({ kind: 'repaired', why: 'a log was cut' })).toMatchObject({ severity: 'info', title: 'Project repaired' });
    const unsure = noticeBanner({ kind: 'repaired', why: 'the last save before the crash could not be confirmed on the disk (os error 5); the next save tries again' });
    expect(unsure).toMatchObject({ severity: 'warning', title: 'Last save not confirmed' });
    expect(unsure?.message).not.toMatch(/damaged|os error/);
    expect(withConvertedSceneNames(n, () => null)).toBe(n);
  });

  it('an open\'s banners: a setAside its audioSourceMissing explains is said once; alone it is said', () => {
    const setAside = { kind: 'setAside', seq: 4, saved: SAVED, why: 'w', skipped: [4] };
    const missing = { kind: 'audioSourceMissing', ref: 'audio/x.wav', seq: 4, skipped: [{ seq: 4, why: 'w' }], saved: SAVED };
    expect(openNoticeBanners([setAside, missing]).map((b) => b.title)).toEqual(['Audio file missing']);
    expect(openNoticeBanners([setAside]).map((b) => b.title)).toEqual(['Some edits set aside']);
    expect(openNoticeBanners([{ kind: 'unknownNewKind' }])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('4. intent.log: the open\'s placeholders', () => {
  const page = (entries: unknown[]): BridgeResult<unknown> => ({ ok: true, data: { entries, firstSeq: 1, lastSeq: 9 } });
  const placeholder = {
    seq: 5,
    actor: 'core:open',
    command: 'intent.skipped',
    params: { reason: 'BLOB_MISSING', ref: 'audio/x.wav', dependsOn: [], orphanIds: ['c1'], why: 'names the missing file', saved: SAVED },
    undo: false,
  };

  it('reads a placeholder (no scope) beside ordinary lines; it is never an undo target', () => {
    const r = parseLogReply(
      page([
        { seq: 4, actor: 'app', command: 'scene.rename', group: null, at: 10, scope: ['scene:s'] },
        placeholder,
        { seq: 6, actor: 'core:open', command: 'intent.skipped', params: { reason: 'BLOB_MISSING', ref: null, dependsOn: [5], orphanIds: [], why: 'shares the track\'s clip list', saved: null }, undo: false },
        { seq: 7, actor: 'agent:r1', command: 'track.setLevel', scope: ['track:t'] },
      ])
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.entries.map((e) => [e.seq, e.command, e.undo])).toEqual([
      [4, 'scene.rename', true],
      [5, INTENT_SKIPPED, false],
      [6, INTENT_SKIPPED, false],
      [7, 'track.setLevel', true],
    ]);
    expect(r.data.entries[1]).toEqual({
      seq: 5,
      actor: 'core:open',
      command: 'intent.skipped',
      group: null,
      at: null,
      scope: [],
      undo: false,
      setAside: { reason: 'BLOB_MISSING', ref: 'audio/x.wav', dependsOn: [], orphanIds: ['c1'], why: 'names the missing file', saved: SAVED },
    });
    expect(r.data.entries[2].setAside).toMatchObject({ ref: null, dependsOn: [5], saved: null });
    expect(r.data.entries[0].setAside).toBeUndefined();
  });

  it('the shape check is unchanged: a scope that is not a string list refuses the page', () => {
    expect(parseLogReply(page([{ seq: 4, actor: 'app', command: 'scene.rename', scope: 'scene:s' }])).ok).toBe(false);
    expect(parseLogReply(page([{ ...placeholder, scope: [1] }])).ok).toBe(false);
  });

  it('even a placeholder the core marks undoable reads as not undoable', () => {
    const r = parseLogReply(page([{ ...placeholder, undo: true }]));
    expect(r.ok && r.data.entries[0].undo).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('6. the set-aside edits in trash/ (read-only)', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 's516-trash-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a tail of the project log or of an arrangement log is set aside; a trashed blob is not', () => {
    expect(trashOriginal('arrangement%2Fa1%2Fops.jsonl.tail-3-8.1762500000')).toBe('arrangement/a1/ops.jsonl.tail-3-8');
    expect(trashOriginal('100%25.wav.1762500000')).toBe('100%.wav');
    expect(trashOriginal('noStamp')).toBeNull();
    expect(isSetAsideTail('intents.jsonl.tail-4-9.1762500000')).toBe(true);
    expect(isSetAsideTail('arrangement%2Fa1%2Fops.jsonl.tail-3-8.1762500000')).toBe(true);
    expect(isSetAsideTail('audio%2Fab.wav.1762500000')).toBe(false);
    expect(isSetAsideTail('other.jsonl.tail-4-9.1762500000')).toBe(false);
    expect(isSetAsideTail('intents.jsonl.tail-4.1762500000')).toBe(false);
    expect(isSetAsideTail('intents.jsonl.tail-4-9')).toBe(false);
    expect(summarizeSetAside([])).toBeNull();
    expect(summarizeSetAside([{ name: 'intents.jsonl.tail-4-9.1', size: 10 }, { name: 'audio%2Fx.wav.1', size: 99 }])).toEqual({ files: 1, bytes: 10, canEmpty: true });
  });

  it('reads the package without opening a file; no trash/ is none', () => {
    expect(readCoreSetAside(dir)).toBeNull();
    fs.mkdirSync(path.join(dir, 'trash'));
    fs.writeFileSync(path.join(dir, 'trash', 'intents.jsonl.tail-4-9.1762500000'), Buffer.alloc(3 * 1024 * 1024));
    fs.writeFileSync(path.join(dir, 'trash', 'arrangement%2Fa1%2Fops.jsonl.tail-3-8.1762500001'), Buffer.alloc(1024));
    fs.writeFileSync(path.join(dir, 'trash', 'audio%2Fab.wav.1762500000'), Buffer.alloc(10));
    const s = readCoreSetAside(dir);
    expect(s).toEqual({ files: 2, bytes: 3 * 1024 * 1024 + 1024, canEmpty: true });
    expect(setAsideText(s)).toBe("2 sets of set-aside edits are kept in this project's trash (3 MB) until you empty it.");
    expect(setAsideText(null)).toBeNull();
    // Read-only: nothing under the package changed.
    expect(fs.readdirSync(path.join(dir, 'trash')).sort()).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('5. KI-7: the snapshot lists the arrangements', () => {
  it('parses project.snapshot.arrangements; absent is null (an older core)', () => {
    const raw = new FakeCore().initialSnapshot() as Record<string, unknown>;
    const without = parseCoreSnapshot(raw, 0);
    expect(without.ok && without.value.arrangements).toBeNull();
    const withList = parseCoreSnapshot({ ...raw, arrangements: [{ id: 'a1', name: 'Song', headSeq: 7, readOnly: null, addedSeq: 2 }, { id: 'a2', readOnly: 'journal late' }] }, 0);
    expect(withList.ok && withList.value.arrangements).toEqual([
      { id: 'a1', name: 'Song', headSeq: 7, readOnly: null, addedSeq: 2 },
      { id: 'a2', name: '', headSeq: 0, readOnly: 'journal late', addedSeq: 0 },
    ]);
    const bad = parseCoreSnapshot({ ...raw, arrangements: {} }, 0);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.path).toBe('/arrangements');
  });
});

/** The S4 fake core, plus the arrangements its snapshot lists and `arrangement.insert` (acc3950's shapes). */
class FakeCoreArr extends FakeCore {
  listed: Array<Record<string, unknown>> | null = [];
  inserted: Array<{ arrangementId: string; doc: unknown }> = [];

  override projectClient(): CoreProjectClient {
    const c = super.projectClient();
    const snap = c.snapshot?.bind(c);
    return {
      ...c,
      snapshot: async () => {
        const r = await (snap as NonNullable<typeof snap>)();
        if (r.ok && this.listed) (r.data.raw as Record<string, unknown>).arrangements = JSON.parse(JSON.stringify(this.listed));
        return r;
      },
    };
  }

  override initialSnapshot(): Record<string, unknown> {
    const s = super.initialSnapshot() as Record<string, unknown>;
    return this.listed ? { ...s, arrangements: JSON.parse(JSON.stringify(this.listed)) } : s;
  }

  protected override apply(command: string, p: Record<string, unknown>): { scope: string[]; result: Record<string, unknown> } | BridgeResult<unknown> {
    if (command === 'arrangement.insert') {
      const id = String(p.arrangementId);
      this.inserted.push({ arrangementId: id, doc: p.doc });
      this.listed?.push({ id, name: String((p.doc as { name?: unknown }).name ?? ''), headSeq: 0, readOnly: null, addedSeq: this.seq + 1 });
      return { scope: [`arrangement:${id}`], result: {} };
    }
    return super.apply(command, p as never);
  }
}

describe('5. KI-7: create with intent.submit arrangement.insert', () => {
  let fake: FakeCoreArr;
  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    _setCoreArrangementListingForTests(null);
    fake = installFakeCore(new FakeCoreArr()) as FakeCoreArr;
  });
  afterEach(() => {
    uninstallFakeCore();
    jest.restoreAllMocks();
  });

  it('sends ONE arrangement.insert {arrangementId, doc} (never applyOps create_arrangement), seeded from the core\'s scenes, then lists it', async () => {
    expect(coreProjectArrangementId()).toEqual({ ok: false, absence: 'none' });
    let n = 0;
    const r = await createCoreArrangement({ newId: () => `id-${++n}` });
    expect(r).toMatchObject({ ok: true, arrangementId: 'id-1', created: true });
    const submits = fake.submits();
    expect(submits).toHaveLength(1);
    expect(submits[0].command).toBe('arrangement.insert');
    const params = submits[0].params as { arrangementId: string; doc: Record<string, unknown> };
    expect(params.arrangementId).toBe('id-1');
    expect(Object.keys(params)).toEqual(['arrangementId', 'doc']);
    expect(validateDoc(params.doc)).toEqual([]);
    expect(params.doc.id).toBe('id-1');
    expect(params.doc.projectId).toBe(IDS.project);
    const scenes = coreScenes((activeCoreDocument()?.doc ?? { project: { decks: [] } }).project as never).length;
    expect(Object.keys(params.doc.instances as object)).toHaveLength(scenes);
    expect(r.ok && r.instanceCount).toBe(scenes);
    expect(fake.calls.some((c) => c.method === 'arrangement.applyOps')).toBe(false);
    // Read-your-writes: the store's snapshot lists it, and it is the project's arrangement.
    expect(coreProjectArrangementId()).toEqual({ ok: true, arrangementId: 'id-1' });
  });

  it('seed: false is the bare create; one already listed is answered, not made again (S-105)', async () => {
    const r = await createCoreArrangement({ seed: false, name: 'Song', newId: () => 'bare' });
    expect(r).toMatchObject({ ok: true, arrangementId: 'bare', created: true, instanceCount: 0 });
    expect((fake.inserted[0].doc as { name: string }).name).toBe('Song');
    const again = await createCoreArrangement({ newId: () => 'other' });
    expect(again).toEqual({ ok: true, arrangementId: 'bare', created: false, seq: null, instanceCount: 0 });
    expect(fake.submits()).toHaveLength(1);
  });

  it('several listed, or a core that lists none at all, is refused and nothing is sent', async () => {
    _setCoreArrangementListingForTests(() => [
      { id: 'a', name: '', headSeq: 0, readOnly: null, addedSeq: 0 },
      { id: 'b', name: '', headSeq: 0, readOnly: null, addedSeq: 0 },
    ]);
    // createCoreArrangement reads the held document, not the seam: a held list of two is refused too.
    expect(coreProjectArrangementId()).toEqual({ ok: false, absence: 'several' });
    _setCoreArrangementListingForTests(null);
    fake.listed = null;
    uninstallFakeCore();
    fake = installFakeCore(Object.assign(new FakeCoreArr(), { listed: null })) as FakeCoreArr;
    const r = await createCoreArrangement();
    expect(r).toMatchObject({ ok: false, errorCode: 'ENGINE_ERROR' });
    expect(fake.submits()).toHaveLength(0);
  });

  it('a refusal from the core is the answer (nothing listed)', async () => {
    fake.failNext = { errorCode: 'INVALID_PARAMS', error: '/params/doc: bad' };
    const r = await createCoreArrangement({ newId: () => 'x' });
    expect(r).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect(coreProjectArrangementId()).toEqual({ ok: false, absence: 'none' });
  });

  it('a slow disk, still busy with the save before: the same request is sent again, and the arrangement is there', async () => {
    fake.failNext = { errorCode: 'WRITER_BUSY', error: 'An arrangement request is waiting for the package writer; retry' };
    expect(await createCoreArrangement({ newId: () => 'slow' })).toMatchObject({ ok: true, arrangementId: 'slow', created: true });
    expect(fake.submits().map(({ params }) => (params as { arrangementId: string }).arrangementId)).toEqual(['slow', 'slow']);
    expect(coreProjectArrangementId()).toEqual({ ok: true, arrangementId: 'slow' });
  });

  it('no core project: refused, nothing sent', async () => {
    uninstallFakeCore();
    expect(await createCoreArrangement()).toMatchObject({ ok: false, errorCode: 'NO_PROJECT' });
    fake = installFakeCore(new FakeCoreArr()) as FakeCoreArr;
  });
});

describe('S-516 r2 + S-522: arrangement_start on core projects makes the arrangement, then a job renders its stems', () => {
  let fake: FakeCoreArr;
  let transport: FakeCoreTransport;
  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    _setCoreArrangementListingForTests(null);
    fake = installFakeCore(new FakeCoreArr()) as FakeCoreArr;
    transport = new FakeCoreTransport(() => activeCoreDocument()?.doc ?? null);
    _setCoreTransportEngineForTests(transport);
  });
  afterEach(() => {
    _setCoreTransportEngineForTests(null);
    uninstallFakeCore();
    jest.restoreAllMocks();
  });

  it('is routed to the core (and, S-522, so is arrangement_play)', () => {
    expect(classifyToolForCore('arrangement_start')).toEqual({ core: 'native', route: 'core' });
    expect(classifyToolForCore('arrangement_play')).toEqual({ core: 'native', route: 'core' });
  });

  it('created: one arrangement.insert, announced with the job envelope', async () => {
    const r = await CORE_ARRANGEMENT_TOOL_HANDLERS.arrangement_start({});
    expect(r.success).toBe(true);
    expect(fake.submits().map((x) => x.command)).toEqual(['arrangement.insert']);
    const id = (fake.submits()[0].params as { arrangementId: string }).arrangementId;
    expect(coreProjectArrangementId()).toEqual({ ok: true, arrangementId: id });
    expect(r.events?.map((e) => e.type)).toEqual(['arrangement:edited']);
  });

  it('already existed: nothing inserted, no edit event', async () => {
    await CORE_ARRANGEMENT_TOOL_HANDLERS.arrangement_start({});
    const r = await CORE_ARRANGEMENT_TOOL_HANDLERS.arrangement_start({});
    expect(r.success).toBe(true);
    expect(fake.submits()).toHaveLength(1);
    expect(r.events).toBeUndefined();
  });

  it('a core refusal of the create is the tool\'s failure (nothing listed, no job)', async () => {
    fake.failNext = { errorCode: 'INVALID_PARAMS', error: '/params/doc: bad' };
    const r = await CORE_ARRANGEMENT_TOOL_HANDLERS.arrangement_start({});
    expect(r.success).toBe(false);
    expect(r.changes).toMatchObject({ coreErrorCode: 'INVALID_PARAMS' });
    expect(coreProjectArrangementId()).toEqual({ ok: false, absence: 'none' });
    expect(transport.calls).toEqual([]);
  });
});

