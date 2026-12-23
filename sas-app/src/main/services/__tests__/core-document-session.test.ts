/**
 * @jest-environment node
 *
 * S-485 (L5 S3): the read model inside the core project lifecycle (core-project-session.ts + core-document-runtime.ts).
 *   - the open reads ONE snapshot for both the head and the document, and the document is held before the panels
 *     hear `projectLoaded` (so their first get-current-project already reads it);
 *   - every core event reaches the store; close clears it; Save As re-reads it under the new id;
 *   - an unreadable document fails the open (REPLY_SHAPE) and releases the package;
 *   - flag off: no core project, so every read route answers null (the legacy handlers run) and no store exists.
 * No engine, no socket, no real user data (the library index lives in a scratch folder).
 */
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LibraryIndex } from '../../library/library-index';
import { canonicalPackagePath } from '../../library/package-path';
import { getCurrentCoreProject, updateCurrentCoreProject } from '../core-project-state';
import { parseSnapshotHead, type CoreCallResult, type CoreProjectClient, type CoreSnapshotHead } from '../core-project-client';
import {
  _resetCoreProjectSessionForTests,
  closeCoreProject,
  openCoreProject,
  saveCoreProjectAs,
  setCoreProjectSessionDeps,
  type CoreProjectSessionDeps,
} from '../core-project-session';
import {
  _resetCoreDocumentRuntimeForTests,
  activeCoreDocument,
  coreCurrentProjectResponse,
  coreDocumentHooksFor,
  coreSceneBarsResponse,
  coreSceneTimeSignatureResponse,
  peekCoreDocumentStore,
  eventActorForCoreActor,
  provenanceForCoreActor,
  whenCoreDocumentAt,
} from '../core-document-runtime';
import type { CoreDocumentChange } from '../core-document-store';
import { IDS, SCOPE, intentApplied, snapshot, songProject, withTrackLevel } from './fixtures/core-s3-transcripts';

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

class FakeCore implements CoreProjectClient {
  readonly calls: string[] = [];
  readonly snapshots: Array<Record<string, unknown>> = [];
  /** Events the core sends in the same chunk as the next snapshot reply, dispatched before the reply resolves. */
  readonly sameChunk: Array<{ name: string; params: Record<string, unknown> }> = [];
  private listeners: Array<(name: string, params: Record<string, unknown>) => void> = [];
  private linkListeners: Array<() => void> = [];

  restoreLink(): void {
    for (const l of this.linkListeners) l();
  }

  onLinkRestored(listener: () => void): () => void {
    this.linkListeners.push(listener);
    return () => {
      this.linkListeners = this.linkListeners.filter((l) => l !== listener);
    };
  }

  constructor(private readonly pkg: string) {}

  emit(name: string, params: Record<string, unknown>): void {
    for (const l of this.listeners) l(name, params);
  }

  stopTransport(): Promise<void> {
    this.calls.push('transport.stop');
    return Promise.resolve();
  }
  open(p: string): Promise<CoreCallResult<{ path: string; seq: number; committed: { generation: number; lastSeq: number }; replayed: number; mode: 'readWrite'; notices: [] }>> {
    this.calls.push(`project.open ${p}`);
    return Promise.resolve({ ok: true, data: { path: p, seq: 3, committed: { generation: 1, lastSeq: 3 }, replayed: 0, mode: 'readWrite', notices: [] } });
  }
  create(): Promise<CoreCallResult<never>> {
    return Promise.reject(new Error('unused'));
  }
  save(): Promise<CoreCallResult<{ nothingToSave: boolean }>> {
    return Promise.resolve({ ok: true, data: { nothingToSave: true } });
  }
  /** S-1118: the next project.saveAs answers this refusal instead (once). */
  saveAsRefusal: { errorCode: string; error: string } | null = null;

  saveAs(p: string): Promise<CoreCallResult<{ path: string; projectId: string; committed: { generation: number; lastSeq: number }; fallback: boolean }>> {
    this.calls.push(`project.saveAs ${p}`);
    const refusal = this.saveAsRefusal;
    this.saveAsRefusal = null;
    if (refusal) return Promise.resolve({ ok: false, ...refusal });
    return Promise.resolve({ ok: true, data: { path: p, projectId: '77777777-7777-4777-8777-777777777777', committed: { generation: 2, lastSeq: 3 }, fallback: false } });
  }
  close(): Promise<CoreCallResult<void>> {
    this.calls.push('project.close');
    return Promise.resolve({ ok: true, data: undefined });
  }
  snapshotHead(): Promise<CoreCallResult<CoreSnapshotHead>> {
    this.calls.push('project.snapshot(head)');
    return Promise.resolve(parseSnapshotHead({ ok: true, data: this.next() }));
  }
  /** Round 3 N-6: the next snapshot() throws instead of answering. */
  throwNext = false;

  snapshot(): Promise<CoreCallResult<{ head: CoreSnapshotHead; raw: unknown }>> {
    this.calls.push('project.snapshot');
    if (this.throwNext) {
      this.throwNext = false;
      return Promise.reject(new Error('socket destroyed'));
    }
    const raw = this.next();
    const head = parseSnapshotHead({ ok: true, data: raw });
    // handleData dispatches the chunk's events synchronously; the reply's continuation runs after them.
    for (const e of this.sameChunk.splice(0)) this.emit(e.name, e.params);
    return Promise.resolve(head.ok ? { ok: true, data: { head: head.data, raw } } : head);
  }
  clips(): Promise<CoreCallResult<unknown>> {
    return Promise.resolve({ ok: true, data: { clips: [] } });
  }
  onEvent(listener: (name: string, params: Record<string, unknown>) => void): () => void {
    this.listeners.push(listener);
    return () => undefined;
  }
  private next(): Record<string, unknown> {
    const s = this.snapshots.shift();
    if (!s) throw new Error(`unexpected snapshot read for ${this.pkg}`);
    return s;
  }
}

let scratch: string;
let library: LibraryIndex;
let core: FakeCore;
let changes: CoreDocumentChange[];
let seenAtProjectLoaded: unknown;
let pkg: string;

/** A readable package folder (S2 r2's open checks the manifest before it closes anything). */
function writePackage(dir: string, id: string, name: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const project = Buffer.from(JSON.stringify({ id, name, tempo: 120 }));
  fs.writeFileSync(path.join(dir, 'project.json'), project);
  const manifest = {
    schema: 'sas-project/1',
    formatVersion: 6,
    generation: 1,
    savedAt: '2026-11-05T10:00:00Z',
    appVersion: '',
    coreVersion: 'test',
    files: { 'project.json': { sha256: createHash('sha256').update(project).digest('hex'), size: project.length } },
    logs: {},
    audio: {},
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
}

function install(): void {
  const deps: CoreProjectSessionDeps = {
    client: core,
    library: () => library,
    cleanupForSwitch: () => Promise.resolve(),
    applyBinding: () => undefined,
    emitSwitched: () => undefined,
    emitProjectLoaded: () => {
      seenAtProjectLoaded = coreCurrentProjectResponse();
    },
    toast: () => undefined,
    defaultProjectsFolder: () => scratch,
    homeDir: () => path.join(scratch, 'home'),
    now: () => new Date('2026-11-05T12:00:00.000Z'),
    log: () => undefined,
    warn: () => undefined,
    document: coreDocumentHooksFor(core),
  };
  setCoreProjectSessionDeps(deps);
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 's485-session-'));
  pkg = path.join(scratch, 'Song.sasproject');
  writePackage(pkg, IDS.project, 'Song');
  library = new LibraryIndex(path.join(scratch, 'library.db'));
  core = new FakeCore(pkg);
  changes = [];
  seenAtProjectLoaded = undefined;
  _resetCoreProjectSessionForTests();
  _resetCoreDocumentRuntimeForTests((c) => changes.push(c));
});

afterEach(() => {
  library.close();
  _resetCoreProjectSessionForTests();
  _resetCoreDocumentRuntimeForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('flag off: no core project, so the read routes answer null and no store exists', () => {
  it('every route is null and nothing is constructed', () => {
    _resetCoreDocumentRuntimeForTests(null);
    expect(coreCurrentProjectResponse()).toBeNull();
    expect(coreSceneBarsResponse(IDS.verse)).toBeNull();
    expect(coreSceneTimeSignatureResponse(IDS.verse)).toBeNull();
    expect(activeCoreDocument()).toBeNull();
    expect(peekCoreDocumentStore()).toBeNull();
  });
});

describe('the read model in the lifecycle', () => {
  it('the open reads one snapshot, and the document is held before the panels hear projectLoaded', async () => {
    install();
    core.snapshots.push(snapshot({ seq: 3 }));
    const r = await openCoreProject({ kind: 'core', path: pkg });
    expect(r.success).toBe(true);
    expect(core.calls.filter((c) => c.startsWith('project.snapshot'))).toEqual(['project.snapshot']);
    expect(seenAtProjectLoaded).toMatchObject({ success: true, project: { name: 'Song', guid: IDS.project } });
    expect(coreSceneBarsResponse(IDS.chorus)).toEqual({ success: true, bars: 8 });
    expect(coreSceneTimeSignatureResponse(IDS.chorus)).toEqual({ success: true, timeSignature: '3/4' });
  });

  it('core events reach the store; its changes are relayed with the actor', async () => {
    install();
    core.snapshots.push(snapshot({ seq: 3 }));
    await openCoreProject({ kind: 'core', path: pkg });
    const id = `core:${canonicalPackagePath(pkg)}`;
    core.snapshots.push(snapshot({ seq: 4, project: withTrackLevel(-9) }));
    core.emit('intentApplied', intentApplied(4, [SCOPE.trackLevel(IDS.bass)], 'agent:run-9'));
    await peekCoreDocumentStore()?.whenIdle();
    await flush();
    expect(changes).toEqual([
      { projectId: id, seq: 4, fromSeq: 3, scope: [SCOPE.trackLevel(IDS.bass)], actor: 'agent:run-9', actors: ['agent:run-9'], reason: 'intent' },
    ]);
    await expect(whenCoreDocumentAt(4)).resolves.toMatchObject({ seq: 4 });
  });

  it('S1c: an intent in the same chunk as the open\'s snapshot reply is not lost', async () => {
    install();
    core.snapshots.push(snapshot({ seq: 3 }));
    core.sameChunk.push({ name: 'intentApplied', params: intentApplied(4, [SCOPE.trackLevel(IDS.bass)], 'user') });
    core.snapshots.push(snapshot({ seq: 4, project: withTrackLevel(-4) }));
    const r = await openCoreProject({ kind: 'core', path: pkg });
    expect(r.success).toBe(true);
    await peekCoreDocumentStore()?.whenIdle();
    expect(activeCoreDocument()?.doc.seq).toBe(4);
    expect(core.calls.filter((c) => c.startsWith('project.snapshot'))).toEqual(['project.snapshot', 'project.snapshot']);
  });

  it('S1b: a restored engine link resyncs the document', async () => {
    install();
    core.snapshots.push(snapshot({ seq: 3 }));
    await openCoreProject({ kind: 'core', path: pkg });
    core.snapshots.push(snapshot({ seq: 7 }));
    core.restoreLink();
    await peekCoreDocumentStore()?.whenIdle();
    expect(activeCoreDocument()?.doc.seq).toBe(7);
    expect(changes.map((c) => c.reason)).toEqual(['resync']);
  });

  it('S-614: the resync read after a restored link restores snapshot.refused (no second snapshot read)', async () => {
    install();
    core.snapshots.push(snapshot({ seq: 3 }));
    await openCoreProject({ kind: 'core', path: pkg });
    expect(getCurrentCoreProject()?.notices.some((n) => n.kind === 'commitRefused')).toBe(false);
    core.snapshots.push({ ...snapshot({ seq: 7 }), refused: { code: 'BLOB_MISSING', path: 'audio/a.wav', why: 'w', generation: 1 } });
    core.restoreLink();
    await peekCoreDocumentStore()?.whenIdle();
    expect(activeCoreDocument()?.doc.seq).toBe(7);
    expect(getCurrentCoreProject()?.notices.filter((n) => n.kind === 'commitRefused')).toEqual([
      { kind: 'commitRefused', op: 'commit', code: 'BLOB_MISSING', path: 'audio/a.wav', why: 'w', generation: 1, restored: true },
    ]);
    // an ordinary later read (not after a reconnect) changes nothing on its own
    core.snapshots.push(snapshot({ seq: 8 }));
    core.emit('intentApplied', intentApplied(8, [SCOPE.trackLevel(IDS.bass)], 'user'));
    await peekCoreDocumentStore()?.whenIdle();
    expect(getCurrentCoreProject()?.notices.some((n) => n.kind === 'commitRefused')).toBe(true);
  });

  it('S-614 red team: a resync answered after a projectCommitted it predates is ignored, and the next read is checked', async () => {
    install();
    core.snapshots.push(snapshot({ seq: 3 }));
    await openCoreProject({ kind: 'core', path: pkg });
    // the reply to the resync read carries the old refusal; the commit's event is dispatched before it resolves
    core.sameChunk.push({ name: 'projectCommitted', params: { generation: 2, lastSeq: 3 } });
    core.snapshots.push({ ...snapshot({ seq: 3 }), refused: { code: 'BLOB_MISSING', path: 'audio/a.wav', why: 'w', generation: 1 } });
    core.restoreLink();
    await peekCoreDocumentStore()?.whenIdle();
    expect(getCurrentCoreProject()?.notices.some((n) => n.kind === 'commitRefused')).toBe(false);
    // the check stays due: the next (current) read restores a refusal that is really in force
    core.snapshots.push({ ...snapshot({ seq: 4, generation: 2, lastSeq: 3 }), refused: { code: 'BLOB_MISSING', path: 'audio/a.wav', why: 'w', generation: 2 } });
    core.emit('intentApplied', intentApplied(4, [SCOPE.trackLevel(IDS.bass)], 'user'));
    await peekCoreDocumentStore()?.whenIdle();
    expect(getCurrentCoreProject()?.notices.filter((n) => n.kind === 'commitRefused')).toHaveLength(1);
  });

  it('S4: a writeFailed read-only session reads as read-only in the DTO', async () => {
    install();
    core.snapshots.push(snapshot({ seq: 3 }));
    await openCoreProject({ kind: 'core', path: pkg });
    expect(coreCurrentProjectResponse()).toMatchObject({ project: { readOnly: false } });
    updateCurrentCoreProject({ readOnly: true, readOnlyWhy: 'a write failed' });
    expect(coreCurrentProjectResponse()).toMatchObject({ project: { readOnly: true } });
  });

  it('close clears the document: the routes answer null again', async () => {
    install();
    core.snapshots.push(snapshot({ seq: 3 }));
    await openCoreProject({ kind: 'core', path: pkg });
    await closeCoreProject();
    expect(peekCoreDocumentStore()?.getDocument()).toBeNull();
    expect(coreCurrentProjectResponse()).toBeNull();
    core.emit('intentApplied', intentApplied(4, []));
    await flush();
    expect(core.calls.filter((c) => c.startsWith('project.snapshot'))).toEqual(['project.snapshot']);
    await expect(whenCoreDocumentAt(1)).rejects.toThrow('No core project');
  });

  it.each(['close', 'move'])('discards a delayed source snapshot and its head after %s', async (operation) => {
    install();
    core.snapshots.push(snapshot({ seq: 3 }));
    await openCoreProject({ kind: 'core', path: pkg });
    const store = peekCoreDocumentStore()!;
    const heads: string[] = [];
    const stop = coreDocumentHooksFor(core).observeSnapshotHeads(head => heads.push(head.project.id));
    const read = core.snapshot.bind(core);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    core.snapshot = async () => {
      const reply = read();
      await wait;
      return reply;
    };
    core.snapshots.push(snapshot({ seq: 4 }));
    const old = store.resync();
    core.snapshot = read;
    const project = { ...songProject(), id: '77777777-7777-4777-8777-777777777777' };
    if (operation === 'close') {
      await closeCoreProject();
    } else {
      core.snapshots.push(snapshot({ seq: 3, project }));
      expect(await saveCoreProjectAs(path.join(scratch, 'Copy.sasproject'))).toMatchObject({ success: true });
    }
    const before = changes.length;
    release();
    await old;
    expect(heads).toEqual([]);
    expect(changes).toHaveLength(before);
    if (operation === 'close') expect(store.getDocument()).toBeNull();
    else {
      expect(store.getDocument()?.project.id).toBe(project.id);
      core.snapshots.push(snapshot({ seq: 4, project }));
      await store.resync();
      expect(heads).toEqual([project.id]);
      expect(store.getDocument()?.seq).toBe(4);
    }
    stop();
  });

  it('Save As reads one snapshot and hands the copy to the store under the new id (N4)', async () => {
    install();
    core.snapshots.push(snapshot({ seq: 3 }));
    await openCoreProject({ kind: 'core', path: pkg });
    const copy = path.join(scratch, 'Copy.sasproject');
    const copyProject = { ...songProject(), id: '77777777-7777-4777-8777-777777777777' };
    core.snapshots.push(snapshot({ seq: 3, project: copyProject }));
    const r = await saveCoreProjectAs(copy);
    expect(r.success).toBe(true);
    await peekCoreDocumentStore()?.whenIdle();
    const a = activeCoreDocument();
    expect(a?.state.id).toBe(getCurrentCoreProject()?.id);
    expect(a?.doc.project.id).toBe('77777777-7777-4777-8777-777777777777');
    expect(core.calls.filter((c) => c.startsWith('project.snapshot'))).toEqual(['project.snapshot', 'project.snapshot']);
    expect(changes.map((c) => c.reason)).toEqual(['resync']);
  });

  it('N-6: a snapshot() that throws fails the open, clears the store and leaves nothing buffering', async () => {
    install();
    core.throwNext = true;
    const r = await openCoreProject({ kind: 'core', path: pkg });
    expect(r).toMatchObject({ success: false, errorCode: 'ENGINE_ERROR' });
    expect(getCurrentCoreProject()).toBeNull();
    expect(peekCoreDocumentStore()?.getDocument()).toBeNull();
    // Nothing buffers after the failed open: an event and a later open see a clean store.
    core.emit('intentApplied', intentApplied(9, []));
    core.snapshots.push(snapshot({ seq: 3 }));
    expect((await openCoreProject({ kind: 'core', path: pkg })).success).toBe(true);
    await peekCoreDocumentStore()?.whenIdle();
    expect(activeCoreDocument()?.doc.seq).toBe(3);
    expect(core.calls.filter((c) => c.startsWith('project.snapshot'))).toHaveLength(2);
  });

  it('an unreadable document fails the open with REPLY_SHAPE and releases the package', async () => {
    install();
    const bad = snapshot({ seq: 3 });
    (bad.project as Record<string, unknown>).decks = 'none';
    core.snapshots.push(bad);
    const r = await openCoreProject({ kind: 'core', path: pkg });
    expect(r).toMatchObject({ success: false, errorCode: 'REPLY_SHAPE' });
    expect(r.error).toContain('/project/decks');
    expect(core.calls).toContain('project.close');
    expect(coreCurrentProjectResponse()).toBeNull();
    expect(seenAtProjectLoaded).toBeUndefined();
  });
});

describe('#139 M2 (D-691): an open or a Save As onto a remembered removal forgets it', () => {
  it('openCoreProject of a removed-from-list package forgets the removal and lists it again', async () => {
    install();
    library.recordOpened(pkg, { uuid: IDS.project, name: 'Song', tempo: 120 }, '2026-11-05T11:00:00.000Z');
    library.removeAndRemember(pkg, '2026-11-05T11:30:00.000Z');
    expect(library.isRemembered(pkg)).toBe(true);
    expect(library.get(pkg)).toBeNull();
    core.snapshots.push(snapshot({ seq: 3 }));
    const r = await openCoreProject({ kind: 'core', path: pkg });
    expect(r.success).toBe(true);
    expect(library.isRemembered(pkg)).toBe(false);
    expect(library.get(pkg)).toMatchObject({ name: 'Song' });
  });

  it('saveCoreProjectAs onto a removed-from-list path forgets the removal and lists the copy', async () => {
    install();
    core.snapshots.push(snapshot({ seq: 3 }));
    expect((await openCoreProject({ kind: 'core', path: pkg })).success).toBe(true);
    const copy = path.join(scratch, 'Copy.sasproject');
    library.removeAndRemember(copy, '2026-11-05T11:30:00.000Z');
    expect(library.isRemembered(copy)).toBe(true);
    core.snapshots.push(snapshot({ seq: 3, project: { ...songProject(), id: '77777777-7777-4777-8777-777777777777' } }));
    const r = await saveCoreProjectAs(copy);
    expect(r.success).toBe(true);
    expect(library.isRemembered(copy)).toBe(false);
    expect(library.get(copy)).not.toBeNull();
  });
});

describe('core actors → provenance and the event actor (N3)', () => {
  it('maps the core actors to the legacy provenance (panel and user writes are the user\'s)', () => {
    expect(['app', 'user', 'cli', 'mcp', 'agent:r1', 'plugin:@sas/drum', 'core:autosave', null].map(provenanceForCoreActor)).toEqual([
      'user',
      'user',
      'cli',
      'agent',
      'agent',
      'user',
      'system',
      'system',
    ]);
  });

  it('an agent actor carries its run id', () => {
    expect(eventActorForCoreActor('agent:run-7')).toMatchObject({ kind: 'agent', runId: 'run-7' });
    expect(eventActorForCoreActor('plugin:@sas/drum')).toMatchObject({ surface: 'plugin' });
    expect(eventActorForCoreActor('app')).toBeNull();
    expect(eventActorForCoreActor(null)).toBeNull();
  });
});

describe('S-1118 (B2, B3): a refused Save As, and Save As as the way out of a failed write', () => {
  const COPY_UUID = '77777777-7777-4777-8777-777777777777';
  /** The core's open epoch: 16 hex digits, or the snapshot parser drops it (`core-document.ts` openEpoch). */
  const EPOCH = '00000000000000e1';

  it('a Save As onto a full disk says so in words, without the engine\'s paths and error number', async () => {
    install();
    core.snapshots.push({ ...snapshot({ seq: 3 }), openEpoch: EPOCH });
    expect((await openCoreProject({ kind: 'core', path: pkg })).success).toBe(true);
    core.saveAsRefusal = { errorCode: 'SAVE_AS_FAILED', error: `clone ${pkg}/intents.jsonl -> /small/.Copy.tmp-1/intents.jsonl: No space left on device (os error 28)` };
    const r = await saveCoreProjectAs(path.join(scratch, 'Copy.sasproject'));
    expect(r).toMatchObject({ success: false, errorCode: 'SAVE_AS_FAILED' });
    expect(r.error).toMatch(/^Not enough free disk space to save this copy\. /);
    expect(r.error).not.toMatch(/os error|intents\.jsonl/);
    core.saveAsRefusal = { errorCode: 'SAVE_AS_FAILED', error: 'something else went wrong' };
    expect((await saveCoreProjectAs(path.join(scratch, 'Copy.sasproject'))).error).toBe('something else went wrong');
  });

  it.each(['SAVE_AS_EXISTS', 'SAVE_AS_FAILED', 'READ_ONLY'])('a Save As refused with %s keeps the document identity', async (errorCode) => {
    install();
    core.snapshots.push({ ...snapshot({ seq: 3 }), openEpoch: EPOCH });
    expect((await openCoreProject({ kind: 'core', path: pkg })).success).toBe(true);
    const store = peekCoreDocumentStore();
    expect(() => store?.captureCheckpointIdentity(IDS.project, EPOCH)).not.toThrow();
    core.saveAsRefusal = { errorCode, error: `${errorCode} from the core` };
    const r = await saveCoreProjectAs(path.join(scratch, 'Taken.sasproject'));
    expect(r).toMatchObject({ success: false, errorCode });
    // The source is still the open document: its checkpoint identity holds (savingAs had cleared the uuid).
    expect(() => store?.captureCheckpointIdentity(IDS.project, EPOCH)).not.toThrow();
    expect(getCurrentCoreProject()?.uuid).toBe(IDS.project);
    // Nothing else was read or written for the refusal.
    expect(core.calls.filter((c) => c.startsWith('project.snapshot'))).toEqual(['project.snapshot']);
  });

  it('after writeFailed, Save As copies the in-memory edits, clears read-only and lists the copy', async () => {
    install();
    core.snapshots.push(snapshot({ seq: 3 }));
    expect((await openCoreProject({ kind: 'core', path: pkg })).success).toBe(true);
    updateCurrentCoreProject({
      readOnly: true,
      readOnlyWhy: 'a write failed: disk full',
      notices: [{ kind: 'writeFailed', why: 'disk full', unsaved: [4, 5] }],
    });
    const copy = path.join(scratch, 'Rescue.sasproject');
    core.snapshots.push(snapshot({ seq: 5, project: { ...songProject(), id: COPY_UUID } }));
    const r = await saveCoreProjectAs(copy);
    expect(r.success).toBe(true);
    expect(core.calls).toContain(`project.saveAs ${path.resolve(copy)}`);
    const now = getCurrentCoreProject();
    expect(now).toMatchObject({ readOnly: false, readOnlyWhy: null, uuid: COPY_UUID });
    expect(now?.notices.some((n) => n.kind === 'writeFailed')).toBe(false);
    expect(library.get(copy)).not.toBeNull();
  });
});
