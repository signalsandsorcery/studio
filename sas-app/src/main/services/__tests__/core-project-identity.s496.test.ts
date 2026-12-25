/**
 * S-496 (S-488 app half + S-493; doc 12 §8.2, §8.3; ADR 0006 D32): the core project session and identity.
 *
 *   - the cloud documentId is `project.id` from the snapshot (D-350), never a path-derived key nor a `documentId` field;
 *   - the identity block of open / snapshot / saveAs is kept; binding:getState shows its row;
 *   - a `reidentified` copy (in the open's notices, or as a later event) and a Save As start with no cloud sync state
 *     (the session asks its `freshDocumentId` dep to drop the new id's state);
 *   - `identityUnavailable` (before any project) is engine-wide and blocks every push;
 *   - `busy` reopens itself with backoff, at most 5 times, then shows Reopen;
 *   - `conflict` asks the D-354 question once per open and answers it with `project.resolveIdentity`.
 * The core is a scripted transcript in the shapes of `l2-package` f6ee007 (control.rs, writer.rs `identity_json`).
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import type { BridgeResult } from '../../../audio-engine/bridge-interface';
import { LibraryIndex } from '../../library/library-index';
import { makeCoreProjectClient, type CoreProjectEngine } from '../core-project-client';
import {
  _resetCoreProjectSessionForTests,
  beginCoreQuit,
  resolveCoreIdentity,
  coreBindingState,
  corePushGateDeps,
  effectiveDocumentId,
  openCoreProject,
  saveCoreProjectAs,
  setCoreProjectSessionDeps,
  type CoreProjectSessionDeps,
  type CoreSessionToast,
} from '../core-project-session';
import { coreIdentityUnavailable, getCurrentCoreProject, noteIdentityUnavailable, setCurrentCoreProject } from '../core-project-state';
import { _setCoreAppDataClientForTests, makeCoreAppDataClient } from '../core-app-data';
import { gateCoreCloudPush } from '../core-cloud-identity';
import { IDENTITY_BUSY_REOPEN_DELAYS_MS } from '../core-identity';

type Ev = { name: string; params: Record<string, unknown> };
type Step = { method: string; events?: Ev[]; reply: BridgeResult<unknown> };

const ok = (data: unknown): BridgeResult<unknown> => ({ ok: true, data });
const closeOk = ok({ success: true });
const stop: Step = { method: 'transport.stop', reply: ok({ success: true }) };

function openReply(resolvedPath: string, extra: Record<string, unknown> = {}): BridgeResult<unknown> {
  return ok({ success: true, path: resolvedPath, seq: 4, committed: { generation: 3, lastSeq: 4 }, replayed: 0, mode: 'readWrite', stale: {}, notices: [], ...extra });
}

function snapshotReply(id: string, name: string, extra: Record<string, unknown> = {}): BridgeResult<unknown> {
  return ok({
    seq: 4,
    committed: { generation: 3, lastSeq: 4 },
    mode: 'readWrite',
    readOnly: null,
    undo: { depth: 0, redoDepth: 0 },
    session: {},
    stale: {},
    schedule: null,
    project: { id, name, tempo: 96, meter: { num: 4, den: 4 }, decks: [], meta: {} },
    ...extra,
  });
}

class TranscriptEngine implements CoreProjectEngine {
  readonly calls: string[] = [];
  emit: (e: Ev) => void = () => undefined;
  constructor(readonly steps: Step[]) {}
  private async answer(method: string): Promise<BridgeResult<unknown>> {
    this.calls.push(method);
    const next = this.steps.shift();
    if (!next) throw new Error(`unexpected call ${method} (transcript exhausted)`);
    if (next.method !== method) throw new Error(`expected ${next.method}, got ${method}`);
    for (const e of next.events ?? []) this.emit(e);
    return next.reply;
  }
  transportStop(): Promise<BridgeResult<unknown>> {
    return this.answer('transport.stop');
  }
  coreProjectOpen(): Promise<BridgeResult<unknown>> {
    return this.answer('project.open');
  }
  coreProjectNew(): Promise<BridgeResult<unknown>> {
    return this.answer('project.new');
  }
  coreProjectSave(): Promise<BridgeResult<unknown>> {
    return this.answer('project.save');
  }
  coreProjectSaveAs(): Promise<BridgeResult<unknown>> {
    return this.answer('project.saveAs');
  }
  coreProjectClose(): Promise<BridgeResult<unknown>> {
    return this.answer('project.close');
  }
  coreProjectSnapshot(): Promise<BridgeResult<unknown>> {
    return this.answer('project.snapshot');
  }
}

function writePackage(dir: string, id: string, name: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const project = Buffer.from(JSON.stringify({ id, name, tempo: 96 }));
  fs.writeFileSync(path.join(dir, 'project.json'), project);
  const manifest = {
    schema: 'sas-project/1',
    formatVersion: 6,
    generation: 3,
    savedAt: '2026-11-05T10:00:00Z',
    appVersion: '',
    coreVersion: 'test',
    files: { 'project.json': { sha256: createHash('sha256').update(project).digest('hex'), size: project.length } },
    logs: {},
    audio: {},
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
}

let scratch: string;
let library: LibraryIndex;
let engine: TranscriptEngine;
let toasts: CoreSessionToast[];
let fresh: string[];
let copied: unknown[] = [];
let asked: string[];
let answers: number[];
let resolveCalls: boolean[];
let loaded = 0;
let deferRetry = false;
let switched = 0;

function harness(steps: Step[]): CoreProjectSessionDeps {
  engine = new TranscriptEngine(steps);
  toasts = [];
  fresh = [];
  asked = [];
  resolveCalls = [];
  loaded = 0;
  switched = 0;
  library = new LibraryIndex(path.join(scratch, 'library.db'));
  const listeners: Array<(e: { eventName: string; params: Record<string, unknown> }) => void> = [];
  engine.emit = (e): void => listeners.forEach((l) => l({ eventName: e.name, params: e.params }));
  const deps: CoreProjectSessionDeps = {
    client: makeCoreProjectClient(
      () => Promise.resolve(engine),
      (listener) => {
        listeners.push(listener);
        return () => undefined;
      }
    ),
    library: () => library,
    cleanupForSwitch: () => Promise.resolve(),
    applyBinding: () => undefined,
    emitSwitched: () => {
      switched++;
    },
    emitProjectLoaded: () => {
      loaded++;
    },
    toast: (t) => toasts.push(t),
    defaultProjectsFolder: () => path.join(scratch, 'Music'),
    homeDir: () => path.join(scratch, 'home'),
    now: () => new Date('2026-11-06T12:00:00Z'),
    log: () => undefined,
    warn: () => undefined,
    ask: async (q) => {
      asked.push(q.message);
      return answers.shift() ?? q.buttons.length - 1;
    },
    freshDocumentId: (id) => fresh.push(id),
    copiedProject: (from, to) => copied.push([from, to]),
    deferBusyRetry: () => deferRetry,
  };
  setCoreProjectSessionDeps(deps);
  return deps;
}

function pkg(name: string, id: string): string {
  const p = path.join(scratch, name);
  writePackage(p, id, name.replace('.sasproject', ''));
  return fs.realpathSync.native(p);
}

beforeEach(() => {
  copied = [];
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 's496-ident-')));
  fs.mkdirSync(path.join(scratch, 'home'), { recursive: true });
  answers = [];
  deferRetry = false;
  _resetCoreProjectSessionForTests();
  _setCoreAppDataClientForTests(
    makeCoreAppDataClient(async () => ({
      coreAppDataCall: async (method, params) => {
        if (method !== 'project.resolveIdentity') return { ok: false, errorCode: 'METHOD_NOT_FOUND', error: method };
        resolveCalls.push(params.keep === true);
        return params.keep === true
          ? ok({ success: true, projectId: 'u-orig', identity: { state: 'ok', copiedFrom: null } })
          : ok({ success: true, projectId: 'u-fresh', identity: { state: 'ok', copiedFrom: 'u-orig' } });
      },
    }))
  );
});

afterEach(() => {
  library?.close();
  _resetCoreProjectSessionForTests();
  _setCoreAppDataClientForTests(null);
  jest.useRealTimers();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('re-read NS2, NS3 and the named mutants', () => {
  const busy = { state: 'busy', why: 'registryBusy', retryable: true, copiedFrom: null };
  const busyOpen = (real: string, id: string, name: string): Step[] => [
    { method: 'project.open', reply: openReply(real, { mode: 'readOnly', identity: busy }) },
    { method: 'project.snapshot', reply: snapshotReply(id, name, { mode: 'readOnly', readOnly: 'identity busy', identity: busy }) },
  ];

  it('retires an automatic busy reopen if a take owns the project, even after recording ends', async () => {
    const real = pkg('Take.sasproject', 'u-take');
    const d = harness([stop, ...busyOpen(real, 'u-take', 'Take'), ...busyOpen(real, 'u-take', 'Take')]);
    jest.useFakeTimers();
    await openCoreProject({ kind: 'core', path: real });
    const before = getCurrentCoreProject()!;
    const reserve = jest.fn<() => undefined>(() => undefined);
    d.reserveRecordingProjectChange = reserve;
    await jest.advanceTimersByTimeAsync(IDENTITY_BUSY_REOPEN_DELAYS_MS[0]! + 1);
    d.reserveRecordingProjectChange = () => () => undefined;
    await jest.advanceTimersByTimeAsync(60_000);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(getCurrentCoreProject()).toBe(before);
    expect(engine.steps).toHaveLength(2);
    expect(coreBindingState(before, true).boundProject.identityRow).toMatchObject({ action: 'reopen', pushBlocked: true });
  });

  it('holds the recording reservation through the retry snapshot, then releases exactly once', async () => {
    const real = pkg('Hold.sasproject', 'u-hold');
    const d = harness([stop, ...busyOpen(real, 'u-hold', 'Hold'), { method: 'project.open', reply: openReply(real) }]);
    jest.useFakeTimers();
    await openCoreProject({ kind: 'core', path: real });
    const release = jest.fn();
    const reserve = jest.fn(() => release);
    d.reserveRecordingProjectChange = reserve;
    let finish!: (reply: BridgeResult<unknown>) => void;
    engine.coreProjectSnapshot = () => new Promise(resolve => { finish = resolve; });
    await jest.advanceTimersByTimeAsync(IDENTITY_BUSY_REOPEN_DELAYS_MS[0]! + 1);
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    finish(snapshotReply('u-hold', 'Hold', { identity: { state: 'ok', copiedFrom: null } }));
    await jest.advanceTimersByTimeAsync(0);
    expect(release).toHaveBeenCalledTimes(1);
    expect(getCurrentCoreProject()?.identity?.state).toBe('ok');
    expect(switched).toBe(1);
  });

  it('drops a retry snapshot that arrives during Quit and releases its reservation', async () => {
    const real = pkg('Late.sasproject', 'u-late');
    const d = harness([stop, ...busyOpen(real, 'u-late', 'Late'), { method: 'project.open', reply: openReply(real) }]);
    jest.useFakeTimers();
    await openCoreProject({ kind: 'core', path: real });
    const before = getCurrentCoreProject();
    const release = jest.fn();
    d.reserveRecordingProjectChange = () => release;
    let finish!: (reply: BridgeResult<unknown>) => void;
    engine.coreProjectSnapshot = () => new Promise(resolve => { finish = resolve; });
    await jest.advanceTimersByTimeAsync(IDENTITY_BUSY_REOPEN_DELAYS_MS[0]! + 1);
    beginCoreQuit();
    finish(snapshotReply('u-late', 'Late', { identity: { state: 'ok', copiedFrom: null } }));
    await jest.advanceTimersByTimeAsync(0);
    expect(release).toHaveBeenCalledTimes(1);
    expect(getCurrentCoreProject()).toBe(before);
    expect(engine.calls).not.toContain('project.close');
  });

  it('leaves Reopen available when the reserved retry rejects, without leaking its reservation', async () => {
    const real = pkg('Fault.sasproject', 'u-fault');
    const d = harness([stop, ...busyOpen(real, 'u-fault', 'Fault')]);
    jest.useFakeTimers();
    await openCoreProject({ kind: 'core', path: real });
    const release = jest.fn();
    d.reserveRecordingProjectChange = () => release;
    engine.coreProjectOpen = async () => { throw new Error('offline'); };
    await jest.advanceTimersByTimeAsync(60_000);
    expect(release).toHaveBeenCalledTimes(1);
    expect(coreBindingState(getCurrentCoreProject()!, true).boundProject.identityRow).toMatchObject({ action: 'reopen' });
    expect(engine.calls).not.toContain('project.close');
  });

  it('NS2: a due retry waits while the transport plays or an agent run works, without spending a try', async () => {
    const real = pkg('D1.sasproject', 'u-d1');
    harness([stop, ...busyOpen(real, 'u-d1', 'D1'), ...busyOpen(real, 'u-d1', 'D1')]);
    jest.useFakeTimers();
    await openCoreProject({ kind: 'core', path: real });
    const firstRevision = coreBindingState(getCurrentCoreProject()!, true).boundProject.bindingRevision;
    deferRetry = true;
    await jest.advanceTimersByTimeAsync(10_000);
    expect(engine.calls.filter((c) => c === 'project.open')).toHaveLength(1);
    deferRetry = false;
    await jest.advanceTimersByTimeAsync(2_001);
    expect(engine.calls.filter((c) => c === 'project.open')).toHaveLength(2);
    expect(firstRevision).toEqual(expect.any(String));
    expect(coreBindingState(getCurrentCoreProject()!, true).boundProject.bindingRevision).not.toBe(firstRevision);
  });

  it('NS3: a user open during the retry RPC: the retry result is discarded, B is never closed or cleared', async () => {
    const realA = pkg('A1.sasproject', 'u-a1');
    const realB = pkg('B1.sasproject', 'u-b1');
    let finishRetry: (r: BridgeResult<unknown>) => void = () => undefined;
    const retryReply = new Promise<BridgeResult<unknown>>((resolve) => {
      finishRetry = resolve;
    });
    harness([
      stop,
      ...busyOpen(realA, 'u-a1', 'A1'),
      { method: 'project.open', reply: openReply(realA) }, // the retry's RPC (its reply is held back below)
      stop,
      { method: 'project.close', reply: closeOk },
      { method: 'project.open', reply: openReply(realB) },
      { method: 'project.snapshot', reply: snapshotReply('u-b1', 'B1', { identity: { state: 'ok', copiedFrom: null } }) },
    ]);
    jest.useFakeTimers();
    await openCoreProject({ kind: 'core', path: realA });
    const orig = engine.coreProjectOpen.bind(engine);
    let first = true;
    engine.coreProjectOpen = async (): Promise<BridgeResult<unknown>> => {
      if (first) {
        first = false;
        void orig();
        return retryReply;
      }
      return orig();
    };
    await jest.advanceTimersByTimeAsync(IDENTITY_BUSY_REOPEN_DELAYS_MS[0]! + 1); // the retry's RPC is in flight
    jest.useRealTimers();
    const opened = await openCoreProject({ kind: 'core', path: realB });
    expect(opened.success).toBe(true);
    finishRetry(openReply(realA));
    await new Promise((r) => setTimeout(r, 5));
    expect(getCurrentCoreProject()?.uuid).toBe('u-b1');
    expect(engine.calls.filter((c) => c === 'project.close')).toHaveLength(1); // only A's, by B's open
    expect(engine.steps).toHaveLength(0);
  });

  it('mutant 4: another project current while the retry RPC ran (no epoch move) still discards it', async () => {
    const real = pkg('M4.sasproject', 'u-m4');
    let finish: (r: BridgeResult<unknown>) => void = () => undefined;
    harness([stop, ...busyOpen(real, 'u-m4', 'M4'), { method: 'project.open', reply: openReply(real) }]);
    jest.useFakeTimers();
    await openCoreProject({ kind: 'core', path: real });
    const orig = engine.coreProjectOpen.bind(engine);
    engine.coreProjectOpen = async (): Promise<BridgeResult<unknown>> => {
      void orig();
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    await jest.advanceTimersByTimeAsync(IDENTITY_BUSY_REOPEN_DELAYS_MS[0]! + 1);
    const cur = getCurrentCoreProject()!;
    setCurrentCoreProject({ ...cur, path: '/elsewhere/Other.sasproject' });
    finish(openReply(real));
    jest.useRealTimers();
    await new Promise((r) => setTimeout(r, 5));
    expect(engine.calls.filter((c) => c === 'project.snapshot')).toHaveLength(1); // no adopt read for the stale retry
  });

  it('mutant 3: an answer for the same path but another uuid (a re-identified copy) is refused before the RPC', async () => {
    const real = pkg('M3.sasproject', 'u-m3');
    const ident = { state: 'unverified', why: 'registryRecovered', copiedFrom: null };
    harness([stop, { method: 'project.open', reply: openReply(real, { identity: ident }) }, { method: 'project.snapshot', reply: snapshotReply('u-m3', 'M3', { identity: ident }) }]);
    await openCoreProject({ kind: 'core', path: real });
    const r = await resolveCoreIdentity(true, { path: getCurrentCoreProject()!.path, uuid: 'u-before-reidentify' });
    expect(r).toMatchObject({ success: false, errorCode: 'PROJECT_CHANGED' });
    expect(resolveCalls).toEqual([]);
  });

  it('NN2: a tool-driven open (emitSwitchedEvent false) never pops the conflict question', async () => {
    const real = pkg('C9.sasproject', 'u-c9');
    const ident = { state: 'conflict', why: 'unverifiedPeer', copiedFrom: null, otherPath: '/x' };
    answers = [0];
    harness([stop, { method: 'project.open', reply: openReply(real, { identity: ident }) }, { method: 'project.snapshot', reply: snapshotReply('u-c9', 'C9', { identity: ident }) }]);
    await openCoreProject({ kind: 'core', path: real }, { emitSwitchedEvent: false });
    await new Promise((r) => setTimeout(r, 5));
    expect(asked).toEqual([]);
  });
});

describe('rework S5, S8, S9', () => {
  it('S9: a later open stops the busy retries; the count resets at close', async () => {
    const real = pkg('B2.sasproject', 'u-b2');
    const ident = { state: 'busy', why: 'registryBusy', retryable: true, copiedFrom: null };
    const busyOpen = (): Step[] => [
      { method: 'project.open', reply: openReply(real, { mode: 'readOnly', identity: ident }) },
      { method: 'project.snapshot', reply: snapshotReply('u-b2', 'B2', { mode: 'readOnly', readOnly: 'identity busy', identity: ident }) },
    ];
    harness([stop, ...busyOpen(), stop, { method: 'project.close', reply: closeOk }, ...busyOpen(), ...busyOpen()]);
    jest.useFakeTimers();
    await openCoreProject({ kind: 'core', path: real });
    // The user opens it again by hand before the first retry: the retry is cancelled, the count restarts.
    await openCoreProject({ kind: 'core', path: real });
    await jest.advanceTimersByTimeAsync(IDENTITY_BUSY_REOPEN_DELAYS_MS[0]! + 1);
    expect(engine.calls.filter((c) => c === 'project.open')).toHaveLength(3); // two opens + ONE retry (not two)
    expect(coreBindingState(getCurrentCoreProject()!, true).boundProject.identityRow).toMatchObject({ title: 'Reopening...' });
  });

  it('S9: no retry after the quit began (the timer guard)', async () => {
    const real = pkg('B3.sasproject', 'u-b3');
    const ident = { state: 'busy', why: 'registryBusy', retryable: true, copiedFrom: null };
    harness([stop, { method: 'project.open', reply: openReply(real, { mode: 'readOnly', identity: ident }) }, { method: 'project.snapshot', reply: snapshotReply('u-b3', 'B3', { mode: 'readOnly', readOnly: 'identity busy', identity: ident }) }]);
    jest.useFakeTimers();
    await openCoreProject({ kind: 'core', path: real });
    beginCoreQuit();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(engine.calls.filter((c) => c === 'project.open')).toHaveLength(1);
  });

  it('S5: an answer for another project is refused PROJECT_CHANGED before any RPC', async () => {
    const real = pkg('P.sasproject', 'u-p');
    const ident = { state: 'unverified', why: 'registryRecovered', copiedFrom: null };
    harness([stop, { method: 'project.open', reply: openReply(real, { identity: ident }) }, { method: 'project.snapshot', reply: snapshotReply('u-p', 'P', { identity: ident }) }]);
    await openCoreProject({ kind: 'core', path: real });
    const r = await resolveCoreIdentity(false, { path: '/elsewhere/Other.sasproject', uuid: 'u-other' });
    expect(r).toMatchObject({ success: false, errorCode: 'PROJECT_CHANGED' });
    expect(resolveCalls).toEqual([]);
    expect(getCurrentCoreProject()?.uuid).toBe('u-p');
  });

  it('S5: the push gate refuses when the project changed while its question was open', async () => {
    const real = pkg('Q.sasproject', 'u-q');
    const ident = { state: 'unverified', why: 'registryRecovered', copiedFrom: null };
    harness([stop, { method: 'project.open', reply: openReply(real, { identity: ident }) }, { method: 'project.snapshot', reply: snapshotReply('u-q', 'Q', { identity: ident }) }]);
    await openCoreProject({ kind: 'core', path: real });
    const deps = corePushGateDeps();
    const swapped = { ...deps, ask: async (): Promise<number> => {
      // While the sheet is up, an agent opens another project (simulated: the open project's identity moves on).
      const cur = getCurrentCoreProject()!;
      setCurrentCoreProject({ ...cur, path: '/elsewhere/B.sasproject', uuid: 'u-b' });
      return 1;
    } };
    expect(await gateCoreCloudPush(swapped, { interactive: true })).toMatchObject({ allowed: false });
    expect(resolveCalls).toEqual([]);
  });

  it('S8: headless never shows a dialog: the push refuses with the question as the reason', async () => {
    const real = pkg('H.sasproject', 'u-h');
    const ident = { state: 'unverified', why: 'registryRecovered', copiedFrom: null };
    harness([stop, { method: 'project.open', reply: openReply(real, { identity: ident }) }, { method: 'project.snapshot', reply: snapshotReply('u-h', 'H', { identity: ident }) }]);
    await openCoreProject({ kind: 'core', path: real });
    const r = await gateCoreCloudPush(corePushGateDeps(), { interactive: false });
    expect(r).toMatchObject({ allowed: false, needsAnswer: true });
    expect(r.allowed === false && r.reason).toContain('Is this the original "H"?');
    expect(asked).toEqual([]);
  });

  it('N5: identityUnavailable recorded by the boot forwarder is toasted once, at the first open', async () => {
    const real = pkg('T.sasproject', 'u-t');
    harness([stop, { method: 'project.open', reply: openReply(real) }, { method: 'project.snapshot', reply: snapshotReply('u-t', 'T', { identity: { state: 'ok', copiedFrom: null } }) }]);
    noteIdentityUnavailable({ kind: 'identityUnavailable', why: 'no registry' });
    await openCoreProject({ kind: 'core', path: real });
    expect(toasts.filter((t) => t.title === 'Cloud sync is off')).toHaveLength(1);
  });

  it('N6: a mid-session reidentified notice updates the identity too', async () => {
    const real = pkg('R.sasproject', 'u-r');
    harness([stop, { method: 'project.open', reply: openReply(real) }, { method: 'project.snapshot', reply: snapshotReply('u-r', 'R', { identity: { state: 'unverified', why: 'registryRecovered', copiedFrom: null } }) }]);
    await openCoreProject({ kind: 'core', path: real });
    engine.emit({ name: 'projectNotice', params: { kind: 'reidentified', projectId: 'u-r2', copiedFrom: 'u-r', why: 'copy' } });
    expect(getCurrentCoreProject()?.identity).toMatchObject({ state: 'ok', copiedFrom: 'u-r' });
  });
});

describe('the cloud documentId (D-350)', () => {
  it('is project.id from the snapshot: never a path key, and a stray documentId field is ignored', async () => {
    const real = pkg('D.sasproject', 'u-d');
    harness([stop, { method: 'project.open', reply: openReply(real) }, { method: 'project.snapshot', reply: snapshotReply('u-d', 'D', { project: { id: 'u-d', name: 'D', tempo: 96, documentId: 'legacy-minted' } }) }]);
    await openCoreProject({ kind: 'core', path: real });
    const cur = getCurrentCoreProject()!;
    expect(effectiveDocumentId(cur)).toBe('u-d');
    expect(coreBindingState(cur, true).boundProject).toMatchObject({ documentId: 'u-d', path: cur.path });
  });
});

describe('the identity block and its rows', () => {
  it('ok: kept, no row; the gate pushes under project.id', async () => {
    const real = pkg('A.sasproject', 'u-a');
    harness([stop, { method: 'project.open', reply: openReply(real, { identity: { state: 'ok', copiedFrom: null } }) }, { method: 'project.snapshot', reply: snapshotReply('u-a', 'A', { identity: { state: 'ok', copiedFrom: null } }) }]);
    await openCoreProject({ kind: 'core', path: real });
    const b = coreBindingState(getCurrentCoreProject()!, true).boundProject;
    expect(b.identity).toEqual({ state: 'ok', why: null });
    expect(b.identityRow).toBeNull();
    expect(await gateCoreCloudPush(corePushGateDeps(), { interactive: true })).toEqual({ allowed: true, documentId: 'u-a' });
  });

  it('no identity block (a core before D32): a "cloud sync is off" row, and no push', async () => {
    const real = pkg('N.sasproject', 'u-n');
    harness([stop, { method: 'project.open', reply: openReply(real) }, { method: 'project.snapshot', reply: snapshotReply('u-n', 'N') }]);
    await openCoreProject({ kind: 'core', path: real });
    expect(coreBindingState(getCurrentCoreProject()!, true).boundProject.identityRow).toMatchObject({ title: 'Cloud sync is off', pushBlocked: true });
    expect(await gateCoreCloudPush(corePushGateDeps(), { interactive: true })).toMatchObject({ allowed: false });
  });

  it('a copy re-identified at the open: the fresh id is the documentId and starts with no cloud sync state; a toast says it', async () => {
    const real = pkg('Copy.sasproject', 'u-orig');
    const notice = { kind: 'reidentified', projectId: 'u-fresh', copiedFrom: 'u-orig', why: 'copy' };
    harness([
      stop,
      { method: 'project.open', events: [{ name: 'projectNotice', params: notice }], reply: openReply(real, { notices: [notice], identity: { state: 'ok', copiedFrom: 'u-orig' } }) },
      { method: 'project.snapshot', reply: snapshotReply('u-fresh', 'Copy', { identity: { state: 'ok', copiedFrom: 'u-orig' } }) },
    ]);
    await openCoreProject({ kind: 'core', path: real });
    expect(getCurrentCoreProject()?.uuid).toBe('u-fresh');
    expect(fresh).toEqual(['u-fresh']);
    expect(copied).toEqual([[{ uuid: 'u-orig', folder: real }, { uuid: 'u-fresh', folder: real }]]);
    expect(toasts.some((t) => t.title === 'Copy identified')).toBe(true);
  });

  it('a reidentified event after the open (a later finalise) is handled like savedAs', async () => {
    const real = pkg('L.sasproject', 'u-l');
    harness([stop, { method: 'project.open', reply: openReply(real) }, { method: 'project.snapshot', reply: snapshotReply('u-l', 'L', { identity: { state: 'ok', copiedFrom: null } }) }]);
    await openCoreProject({ kind: 'core', path: real });
    engine.emit({ name: 'projectNotice', params: { kind: 'reidentified', projectId: 'u-l2', copiedFrom: 'u-l', why: 'fallbackReapplied' } });
    expect(getCurrentCoreProject()?.uuid).toBe('u-l2');
    expect(fresh).toEqual(['u-l2']);
    expect(copied).toEqual([[{ uuid: 'u-l', folder: real }, { uuid: 'u-l2', folder: real }]]);
  });

  it('Save As: the copy\'s fresh id starts with no cloud sync state; its identity is the reply\'s', async () => {
    const real = pkg('S.sasproject', 'u-s');
    const copy = path.join(scratch, 'S copy.sasproject');
    harness([
      stop,
      { method: 'project.open', reply: openReply(real) },
      { method: 'project.snapshot', reply: snapshotReply('u-s', 'S', { identity: { state: 'ok', copiedFrom: null } }) },
      { method: 'project.saveAs', reply: ok({ success: true, path: copy, projectId: 'u-s2', committed: { generation: 1, lastSeq: 4 }, fallback: false, identity: { state: 'ok', copiedFrom: 'u-s' } }) },
      { method: 'project.snapshot', reply: snapshotReply('u-s2', 'S copy', { identity: { state: 'ok', copiedFrom: 'u-s' } }) },
    ]);
    await openCoreProject({ kind: 'core', path: real });
    fs.mkdirSync(copy);
    const r = await saveCoreProjectAs(copy);
    expect(r.success).toBe(true);
    expect(fresh).toEqual(['u-s2']);
    expect(copied).toEqual([[{ uuid: 'u-s', folder: real }, { uuid: 'u-s2', folder: getCurrentCoreProject()?.path }]]);
    expect(effectiveDocumentId(getCurrentCoreProject()!)).toBe('u-s2');
    expect(getCurrentCoreProject()?.identity).toMatchObject({ state: 'ok', copiedFrom: 'u-s' });
  });

  const copyOk = { state: 'ok', copiedFrom: 'u-s' };
  const conflict = { state: 'conflict', why: 'unverifiedPeer', copiedFrom: null, otherPath: '/x' };
  it.each([
    { label: 'no copy identity', source: { state: 'ok', copiedFrom: null }, reply: {}, head: {}, allowed: false },
    { label: 'no inherited source conflict', source: conflict, reply: {}, head: {}, allowed: false },
    { label: 'explicit null head', source: conflict, reply: { identity: copyOk }, head: { identity: null }, allowed: false },
    { label: 'reply only', source: conflict, reply: { identity: copyOk }, head: {}, allowed: true },
    { label: 'fresh head', source: conflict, reply: { identity: conflict }, head: { identity: copyOk }, allowed: true },
  ])('Save As gates the new document using only its own identity ($label)', async ({ source, reply, head, allowed }) => {
    const real = pkg('S.sasproject', 'u-s');
    const copy = path.join(scratch, 'S copy.sasproject');
    harness([
      stop,
      { method: 'project.open', reply: openReply(real) },
      { method: 'project.snapshot', reply: snapshotReply('u-s', 'S', { identity: source }) },
      { method: 'project.saveAs', reply: ok({ success: true, path: copy, projectId: 'u-s2', committed: { generation: 1, lastSeq: 4 }, fallback: false, ...reply }) },
      { method: 'project.snapshot', reply: snapshotReply('u-s2', 'S copy', head) },
    ]);
    await openCoreProject({ kind: 'core', path: real }, { emitSwitchedEvent: false });
    expect(getCurrentCoreProject()?.identity?.state).toBe(source.state);
    fs.mkdirSync(copy);
    expect(await saveCoreProjectAs(copy)).toMatchObject({ success: true });
    const current = getCurrentCoreProject()!;
    expect(effectiveDocumentId(current)).toBe('u-s2');
    if (allowed) expect(current.identity).toMatchObject(copyOk);
    else expect(current.identity).toBeNull();
    const row = coreBindingState(current, true).boundProject.identityRow;
    if (allowed) expect(row).toBeNull();
    else expect(row).toMatchObject({ title: 'Cloud sync is off', pushBlocked: true });
    expect(await gateCoreCloudPush(corePushGateDeps(), { interactive: false })).toMatchObject(
      allowed ? { allowed: true, documentId: 'u-s2' } : { allowed: false },
    );
  });

  it('identityUnavailable before any project (the boot forwarder records it) is engine-wide: rows say cloud sync is off, the gate refuses', async () => {
    const real = pkg('U.sasproject', 'u-u');
    harness([
      stop,
      { method: 'project.open', reply: openReply(real, { identity: { state: 'ok', copiedFrom: null } }) },
      { method: 'project.snapshot', reply: snapshotReply('u-u', 'U', { identity: { state: 'ok', copiedFrom: null } }) },
    ]);
    // sas-core sends it after its first request (the handshake), before the session subscribes: ipc.ts records it.
    expect(noteIdentityUnavailable({ kind: 'identityUnavailable', why: 'started without --registry' })).toBe(true);
    expect(noteIdentityUnavailable({ kind: 'identityUnavailable', why: 'again' })).toBe(false);
    await openCoreProject({ kind: 'core', path: real });
    expect(coreIdentityUnavailable()).toBe('started without --registry');
    expect(coreBindingState(getCurrentCoreProject()!, true).boundProject.identityRow).toMatchObject({ title: 'Cloud sync is off', pushBlocked: true });
    expect(await gateCoreCloudPush(corePushGateDeps(), { interactive: true })).toMatchObject({ allowed: false });
    expect(asked).toEqual([]);
  });

  it('identityUnavailable arriving after the session listens is recorded and told once', async () => {
    const real = pkg('U2.sasproject', 'u-u2');
    harness([stop, { method: 'project.open', reply: openReply(real) }, { method: 'project.snapshot', reply: snapshotReply('u-u2', 'U2', { identity: { state: 'ok', copiedFrom: null } }) }]);
    await openCoreProject({ kind: 'core', path: real });
    engine.emit({ name: 'projectNotice', params: { kind: 'identityUnavailable', why: 'no registry' } });
    engine.emit({ name: 'projectNotice', params: { kind: 'identityUnavailable', why: 'no registry' } });
    expect(coreIdentityUnavailable()).toBe('no registry');
    expect(toasts.filter((t) => t.title === 'Cloud sync is off')).toHaveLength(1);
  });

  it('unverified: editing allowed; the first push asks "Is this the original?" once; No pushes under a fresh id', async () => {
    const real = pkg('V.sasproject', 'u-orig');
    const ident = { state: 'unverified', why: 'registryRecovered', copiedFrom: null };
    harness([stop, { method: 'project.open', reply: openReply(real, { identity: ident }) }, { method: 'project.snapshot', reply: snapshotReply('u-orig', 'V', { identity: ident }) }]);
    await openCoreProject({ kind: 'core', path: real });
    expect(getCurrentCoreProject()?.readOnly).toBe(false);
    expect(coreBindingState(getCurrentCoreProject()!, true).boundProject.identityRow).toMatchObject({ action: 'confirmAtPush' });
    answers = [1];
    expect(await gateCoreCloudPush(corePushGateDeps(), { interactive: true })).toEqual({ allowed: true, documentId: 'u-fresh', resolved: 'reidentified' });
    expect(asked).toEqual(['Is this the original "V"?']);
    expect(resolveCalls).toEqual([false]);
    expect(getCurrentCoreProject()?.uuid).toBe('u-fresh');
    expect(fresh).toEqual(['u-fresh']);
    // Settled: the next push asks nothing.
    expect(await gateCoreCloudPush(corePushGateDeps(), { interactive: true })).toEqual({ allowed: true, documentId: 'u-fresh' });
    expect(asked).toHaveLength(1);
  });

  it('conflict: the D-354 question is asked once at the open; "This folder" keeps the id', async () => {
    const real = pkg('C.sasproject', 'u-orig');
    const ident = { state: 'conflict', why: 'unverifiedPeer', copiedFrom: null, otherPath: '/Volumes/B/C.sasproject' };
    answers = [0];
    harness([stop, { method: 'project.open', reply: openReply(real, { identity: ident }) }, { method: 'project.snapshot', reply: snapshotReply('u-orig', 'C', { identity: ident }) }]);
    await openCoreProject({ kind: 'core', path: real });
    for (let i = 0; i < 50 && getCurrentCoreProject()?.identity?.state !== 'ok'; i++) await new Promise((r) => setTimeout(r, 1));
    expect(asked).toEqual(['Two copies of "C" claim the same cloud arrangements. Which one keeps them?']);
    expect(resolveCalls).toEqual([true]);
    expect(getCurrentCoreProject()?.identity?.state).toBe('ok');
    expect(fresh).toEqual([]);
  });

  it('conflict, "Decide later": editing goes on, nothing is settled, no push until answered', async () => {
    const real = pkg('C2.sasproject', 'u-orig');
    const ident = { state: 'conflict', why: 'unverifiedPeer', copiedFrom: null, otherPath: '/x' };
    answers = [2];
    harness([stop, { method: 'project.open', reply: openReply(real, { identity: ident }) }, { method: 'project.snapshot', reply: snapshotReply('u-orig', 'C2', { identity: ident }) }]);
    await openCoreProject({ kind: 'core', path: real });
    for (let i = 0; i < 20 && asked.length === 0; i++) await new Promise((r) => setTimeout(r, 1));
    expect(resolveCalls).toEqual([]);
    expect(getCurrentCoreProject()?.readOnly).toBe(false);
    expect(coreBindingState(getCurrentCoreProject()!, true).boundProject.identityRow).toMatchObject({ action: 'resolve' });
  });

  it('busy: retries the open IN PLACE with backoff (no stop, close, switch or remount), at most 5 times, then the Reopen row', async () => {
    const real = pkg('B.sasproject', 'u-b');
    const ident = { state: 'busy', why: 'registryBusy', retryable: true, copiedFrom: null };
    const openBusy = (): Step[] => [
      { method: 'project.open', reply: openReply(real, { mode: 'readOnly', identity: ident }) },
      { method: 'project.snapshot', reply: snapshotReply('u-b', 'B', { mode: 'readOnly', readOnly: 'identity busy', identity: ident }) },
    ];
    const steps: Step[] = [stop, ...openBusy()];
    for (let i = 0; i < IDENTITY_BUSY_REOPEN_DELAYS_MS.length; i++) steps.push(...openBusy());
    harness(steps);
    jest.useFakeTimers();
    await openCoreProject({ kind: 'core', path: real });
    expect(coreBindingState(getCurrentCoreProject()!, true).boundProject.identityRow).toMatchObject({ title: 'Reopening...' });
    for (const d of IDENTITY_BUSY_REOPEN_DELAYS_MS) await jest.advanceTimersByTimeAsync(d + 1);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(engine.steps).toHaveLength(0);
    expect(engine.calls.filter((c) => c === 'project.open')).toHaveLength(1 + IDENTITY_BUSY_REOPEN_DELAYS_MS.length);
    expect(engine.calls.filter((c) => c === 'transport.stop' || c === 'project.close')).toEqual(['transport.stop']);
    expect(loaded).toBe(1);
    expect(switched).toBe(1);
    const row = coreBindingState(getCurrentCoreProject()!, true).boundProject.identityRow;
    expect(row).toMatchObject({ action: 'reopen', pushBlocked: true });
    expect(row?.message).not.toMatch(/copy/i);
  });
});
