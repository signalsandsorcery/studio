/**
 * S-483 (L5 slice S2, doc 12 §2.2; red team rework B1, B2, S2-S11): the core project open, new, save, save as, close,
 * the rollback and the legacy fork. (#591 C: a legacy project is never the outgoing one; its save and rollback are gone.)
 *
 * The core is a scripted transcript: each expected request (method + params), the events the core publishes BEFORE
 * its reply, and the reply, in the shapes of `crates/core/src/control.rs` on `s479-c8a`:
 *   - `project.open` / `project.new` → `{success, path (resolved), seq, committed, replayed, mode, stale: {..}, notices}`,
 *     with each notice also pushed as `event.projectNotice` before the reply (`opened`);
 *   - `project.save` → `{success, generation, lastSeq, flushMs, pluginsFlushed, xmlMs, writeMs}`;
 *   - `project.saveAs` → `event.projectCommitted` + `event.projectNotice {kind:"savedAs"}`, then the reply (`saved_as`);
 *   - `project.close` → `event.projectCommitted` (its commit), then `{success:true}`.
 * The package paths go through a symlinked folder, and the core answers the resolved path (`guard::resolve`).
 * No engine, no socket, no real user data: the library index lives in a scratch folder.
 */

import { tellEngineGone } from '../engine-gone';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import type { BridgeResult } from '../../../audio-engine/bridge-interface';
import { LibraryIndex } from '../../library/library-index';
import { makeCoreProjectClient, type CoreProjectEngine } from '../core-project-client';
import {
  _resetCoreProjectSessionForTests,
  beginCoreQuit,
  closeCoreProject,
  closeCoreProjectForQuit,
  COMMIT_REFRESH_MIN_INTERVAL_MS,
  CORE_QUIT_CLOSE_BOUND_MS,
  CORE_QUIT_TOTAL_BOUND_MS,
  CORE_SWITCH_DRAIN_MS,
  coreQuitDeps,
  coreSaveAsRefusal,
  effectiveDocumentId,
  emitCoreSwitch,
  preflightCreateTarget,
  preflightOpenTarget,
  coreBindingState,
  coreProjectStatus,
  describeOpenFailure,
  isCoreTransitionInFlight,
  listCoreAwareProjects,
  newCoreProject,
  openCoreProject,
  openPreparedCoreProject,
  prepareLegacyOpen,
  REFUSE_LEGACY_IN_CORE_ONLY,
  removeCoreProjectFromList,
  saveCoreProject,
  saveCoreProjectAs,
  setCoreProjectSessionDeps,
  type CoreBindingInfo,
  type CoreProjectSessionDeps,
  type CoreSessionToast,
  localCopiesOf,
} from '../core-project-session';
import { heldByAnotherProgram } from './fixtures/held-file';
import { currentBindingRevision, updateCurrentCoreProject, setCurrentCoreProject, getCurrentCoreProject, isCoreProjectClosing, isCoreProjectOpenOrOpening } from '../core-project-state';
import { __resetDocumentDirtyForTesting, getDocumentDirtyState, handleDomainEvent, isDocumentDirty } from '../document-dirty-service';
import { CoreOperationCancelledError, runInCoreOperationGuard } from '../core-operation-guard';
import { AUTO_RETRIED_ENGINE_METHODS } from '../../../audio-engine/engine-busy';
import { APP_DISPLAY_NAME } from '../../../shared/constants/app-display-name';
import { SYSTEM_WORDS } from '../../../shared/system-words';
import { noticeBanner } from '../core-project-notices';

type Ev = { name: string; params: Record<string, unknown> };
type Step = { method: string; params?: Record<string, unknown>; events?: Ev[]; reply: BridgeResult<unknown> | (() => Promise<BridgeResult<unknown>>) };

const ok = (data: unknown): BridgeResult<unknown> => ({ ok: true, data });
const fail = (errorCode: string, error = errorCode): BridgeResult<unknown> => ({ ok: false, errorCode, error });

function openReply(resolvedPath: string, extra: Record<string, unknown> = {}): BridgeResult<unknown> {
  return ok({
    success: true,
    path: resolvedPath,
    seq: 4,
    committed: { generation: 3, lastSeq: 4 },
    replayed: 0,
    mode: 'readWrite',
    stale: {},
    notices: [],
    ...extra,
  });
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

const saveOk = ok({ success: true, generation: 4, lastSeq: 9, flushMs: 0, pluginsFlushed: 0, xmlMs: 1, writeMs: 2 });
const closeOk = ok({ success: true });
const committedEv: Ev = { name: 'projectCommitted', params: { generation: 4, lastSeq: 9 } };

/** A fake engine that answers from the transcript in order and fails the test on any other call. */
class TranscriptEngine implements CoreProjectEngine {
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  emit: (e: Ev) => void = () => undefined;
  constructor(private readonly steps: Step[]) {}
  private async answer(method: string, params: Record<string, unknown>): Promise<BridgeResult<unknown>> {
    this.calls.push({ method, params });
    const next = this.steps.shift();
    if (!next) throw new Error(`unexpected call ${method} (transcript exhausted)`);
    if (next.method !== method) throw new Error(`expected ${next.method}, got ${method}`);
    if (next.params) expect(params).toEqual(next.params);
    for (const e of next.events ?? []) this.emit(e);
    return typeof next.reply === 'function' ? next.reply() : next.reply;
  }
  remaining(): number {
    return this.steps.length;
  }
  transportStop(): Promise<BridgeResult<unknown>> {
    return this.answer('transport.stop', {});
  }
  coreProjectOpen(p: string): Promise<BridgeResult<unknown>> {
    return this.answer('project.open', { path: p });
  }
  coreProjectNew(p: string, name: string, scene?: Record<string, unknown>): Promise<BridgeResult<unknown>> {
    return this.answer('project.new', { name, path: p, ...(scene ? { scene } : {}) });
  }
  coreProjectSave(): Promise<BridgeResult<unknown>> {
    return this.answer('project.save', {});
  }
  coreProjectSaveAs(p: string, replace?: boolean, leaveOut?: boolean, cancelToken?: string): Promise<BridgeResult<unknown>> {
    // As the engine sends it: `replace` and `leaveOut` on the wire only when true.
    return this.answer('project.saveAs', { path: p, ...(replace ? { replace: true } : {}), ...(leaveOut ? { leaveOut: true } : {}), ...(cancelToken ? { cancelToken } : {}) });
  }
  coreProjectClose(): Promise<BridgeResult<unknown>> {
    return this.answer('project.close', {});
  }
  coreProjectSnapshot(): Promise<BridgeResult<unknown>> {
    return this.answer('project.snapshot', {});
  }
}

const stop: Step = { method: 'transport.stop', reply: ok({ success: true }) };

/** Write a minimal sas-project/1 package (manifest + hash-listed project.json). */
function writePackage(dir: string, id: string, name: string, savedAt = '2026-11-05T10:00:00Z'): void {
  fs.mkdirSync(dir, { recursive: true });
  const project = Buffer.from(JSON.stringify({ id, name, tempo: 96 }));
  fs.writeFileSync(path.join(dir, 'project.json'), project);
  const manifest = {
    schema: 'sas-project/1',
    formatVersion: 6,
    generation: 3,
    savedAt,
    appVersion: '',
    coreVersion: 'test',
    files: { 'project.json': { sha256: createHash('sha256').update(project).digest('hex'), size: project.length } },
    logs: {},
    audio: {},
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
}

interface Harness {
  /** S-502: the deps the harness installed (a test may add an optional hook). */
  deps: CoreProjectSessionDeps;
  engine: TranscriptEngine;
  calls: string[];
  toasts: CoreSessionToast[];
  bindings: Array<CoreBindingInfo | null>;
  library: LibraryIndex;
  /** Called inside the open's project-switch cleanup (a point mid-open, before the adopt). */
  onCleanup(fn: (() => void) | null): void;
  libraryChanged(): number;
}

let scratch: string; // the real folder
let viaLink: string; // the same folder through a symlink (what the user picked)
let h: Harness;
let clock = Date.parse('2026-11-05T12:00:00.000Z');

function harness(steps: Step[]): Harness {
  const engine = new TranscriptEngine(steps);
  const calls: string[] = [];
  const toasts: CoreSessionToast[] = [];
  const bindings: Array<CoreBindingInfo | null> = [];
  const library = new LibraryIndex(path.join(scratch, 'library.db'));
  let onCleanup: (() => void) | null = null;
  let libraryChanges = 0;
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
    notifyLibraryChanged: () => {
      libraryChanges++;
    },
    library: () => library,
    cleanupForSwitch: () => {
      calls.push('cleanupForSwitch');
      onCleanup?.();
      return Promise.resolve();
    },
    applyBinding: (info) => {
      bindings.push(info);
    },
    emitSwitched: (id) => calls.push(`switched:${id}`),
    emitProjectLoaded: () => calls.push('projectLoaded'),
    toast: (t) => toasts.push(t),
    defaultProjectsFolder: () => path.join(scratch, 'Music', 'Signals and Sorcery'),
    homeDir: () => path.join(scratch, 'home'),
    now: () => new Date(clock),
    log: () => undefined,
    warn: () => undefined,
  };
  setCoreProjectSessionDeps(deps);
  return {
    deps,
    engine,
    calls,
    toasts,
    bindings,
    library,
    onCleanup: (fn) => {
      onCleanup = fn;
    },
    libraryChanged: () => libraryChanges,
  };
}

/** A package at <scratch>/<name>: returns [the path the user picked (via the link), the resolved path the core echoes]. */
function pkg(name: string, id: string, title = name): [string, string] {
  writePackage(path.join(scratch, name), id, title);
  return [path.join(viaLink, name), fs.realpathSync.native(path.join(scratch, name))];
}

beforeEach(() => {
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 's483-open-')));
  viaLink = path.join(scratch, 'link');
  fs.mkdirSync(path.join(scratch, 'home'), { recursive: true });
  fs.symlinkSync(scratch, viaLink);
  clock = Date.parse('2026-11-05T12:00:00.000Z');
  _resetCoreProjectSessionForTests();
});

afterEach(() => {
  h?.library.close();
  _resetCoreProjectSessionForTests();
  jest.useRealTimers();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('project switch recording guard', () => {
  it('refuses Open, New and Save As before changing either project', async () => {
    const [picked, real] = pkg('Original.sasproject', 'u-a');
    const [target] = pkg('Other.sasproject', 'u-b');
    h = harness([stop, { method: 'project.open', reply: openReply(real) },
      { method: 'project.snapshot', reply: snapshotReply('u-a', 'A') }]);
    expect((await openCoreProject({ kind: 'core', path: picked })).success).toBe(true);
    const calls = [...h.calls];
    h.deps.reserveRecordingProjectChange = () => undefined;
    const expected = { success: false, errorCode: 'RECORDING_UNRESOLVED' };
    const folder = path.join(scratch, 'NotCreated');
    const broadcastLoadingState = jest.fn();
    expect(await openCoreProject({ kind: 'core', path: target }, { broadcastLoadingState })).toMatchObject(expected);
    expect(await newCoreProject({ folder })).toMatchObject(expected);
    expect(await saveCoreProjectAs(path.join(scratch, 'Copy.sasproject'))).toMatchObject(expected);
    expect(broadcastLoadingState).not.toHaveBeenCalled();
    expect(fs.existsSync(folder)).toBe(false);
    expect(h.calls).toEqual(calls);
    expect(getCurrentCoreProject()?.uuid).toBe('u-a');
  });

  it('releases the recording guard after a refused target and after an accepted open', async () => {
    const [picked, real] = pkg('Original.sasproject', 'u-a');
    h = harness([stop, { method: 'project.open', reply: openReply(real) },
      { method: 'project.snapshot', reply: snapshotReply('u-a', 'A') }]);
    const release = jest.fn();
    h.deps.reserveRecordingProjectChange = () => release;
    expect((await openCoreProject({ kind: 'core', path: path.join(scratch, 'missing.sasproject') })).success).toBe(false);
    expect(release).toHaveBeenCalledTimes(1);
    expect((await openCoreProject({ kind: 'core', path: picked })).success).toBe(true);
    expect(release).toHaveBeenCalledTimes(2);
  });
});

describe('openPreparedCoreProject: a project that is made first (a project file)', () => {
  it('makes it in the folder for new projects, then opens it; what refuses it leaves the open project alone', async () => {
    const [, real] = pkg('Made.sasproject', 'u-m', 'Made');
    h = harness([stop, { method: 'project.open', reply: openReply(real) }, { method: 'project.snapshot', reply: snapshotReply('u-m', 'Made') }]);
    const loads: boolean[] = [];
    const hooks = { broadcastLoadingState: (on: boolean): void => { loads.push(on); } };
    expect(await openPreparedCoreProject(async () => ({ ok: false, errorCode: 'PROJECT_FILE', error: 'Not a project.' }), hooks)).toEqual({ success: false, errorCode: 'PROJECT_FILE', error: 'Not a project.' });
    expect(loads).toEqual([true, false]);
    expect(h.calls).toEqual([]);
    const prepare = jest.fn(async (_folder: string) => ({ ok: true as const, path: real }));
    expect(await openPreparedCoreProject(prepare, hooks)).toMatchObject({ success: true, projectPath: real });
    expect(prepare).toHaveBeenCalledWith(path.join(scratch, 'Music', 'Signals and Sorcery'));
    expect(loads[loads.length - 1]).toBe(false);
  });

  it('makes nothing while a take is unresolved, or where projects cannot be kept', async () => {
    h = harness([]);
    const prepare = jest.fn(async () => ({ ok: true as const, path: '/never' }));
    h.deps.defaultProjectsFolder = () => path.join(scratch, 'home', 'Library', 'Mobile Documents', 'Projects');
    expect(await openPreparedCoreProject(prepare)).toMatchObject({ success: false, errorCode: 'PROJECT_CLOUD_SYNCED' });
    h.deps.reserveRecordingProjectChange = () => undefined;
    expect(await openPreparedCoreProject(prepare)).toMatchObject({ success: false, errorCode: 'RECORDING_UNRESOLVED' });
    expect(prepare).not.toHaveBeenCalled();
  });
});

describe('openCoreProject: the order (core mode)', () => {
  it('check, stop, clean up (B1), open, snapshot, index, events', async () => {
    const [picked, real] = pkg('Song.sasproject', 'u-1', 'Song');
    h = harness([
      stop,
      {
        method: 'project.open',
        params: { path: picked },
        events: [{ name: 'projectNotice', params: { kind: 'repaired', why: 'x' } }],
        reply: openReply(real, { notices: [{ kind: 'repaired', why: 'x' }] }),
      },
      { method: 'project.snapshot', reply: snapshotReply('u-1', 'Song') },
    ]);
    const loading: boolean[] = [];
    const r = await openCoreProject({ kind: 'core', path: picked }, { broadcastLoadingState: (l) => loading.push(l) });
    expect(r).toMatchObject({ success: true, kind: 'core', projectId: `core:${real}`, projectPath: real, readOnly: false });
    expect(h.calls).toEqual(['cleanupForSwitch', 'projectLoaded', `switched:core:${real}`]);
    expect(h.engine.remaining()).toBe(0);
    expect(loading).toEqual([true, false]);
    // The id and every key are the RESOLVED path the core answered (S5), not the symlinked one picked.
    expect(getCurrentCoreProject()).toMatchObject({ id: `core:${real}`, path: real, uuid: 'u-1', name: 'Song', mode: 'readWrite' });
    expect(h.bindings).toEqual([{ projectId: `core:${real}`, projectName: 'Song', path: real }]);
    expect(h.library.get(picked)).toMatchObject({ uuid: 'u-1', name: 'Song', lastOpened: '2026-11-05T12:00:00.000Z' });
    expect(h.library.list()).toHaveLength(1);
    // The notice pushed before the reply is not doubled.
    expect(getCurrentCoreProject()?.notices).toEqual([{ kind: 'repaired', why: 'x' }]);
    expect(h.toasts.map((t) => t.title)).toEqual(['Project repaired']);
  });

  // Windows: a virus scanner has the manifest open, with no sharing. For a moment it is waited for; for good it is named.
  (process.platform === 'win32' ? it : it.skip).each([700, 0])('a manifest that another program has open (%i ms; 0: for good)', async (ms) => {
    const [picked, real] = pkg('Song.sasproject', 'u-1', 'Song');
    const held = await heldByAnotherProgram(path.join(real, 'manifest.json'), 'None');
    try {
      h = harness(ms ? [stop, { method: 'project.open', params: { path: picked }, reply: openReply(real) }, { method: 'project.snapshot', reply: snapshotReply('u-1', 'Song') }] : []);
      if (ms) setTimeout(() => void held.letGo(), ms);
      const r = await openCoreProject({ kind: 'core', path: picked });
      expect(r).toMatchObject(ms ? { success: true, projectPath: real } : { success: false, errorCode: 'FILE_HELD', error: expect.stringMatching(/^Another program is using the project's file manifest\.json/) });
      expect(h.engine.remaining()).toBe(0);
    } finally {
      await held.letGo();
    }
  }, 20_000);

  (process.platform === 'win32' ? it : it.skip)('a manifest that this account may not read: after the wait the right is named, not another program', async () => {
    const [picked, real] = pkg('Mine.sasproject', 'u-1', 'Mine');
    const file = path.join(real, 'manifest.json'), everyone = '*S-1-1-0';
    execFileSync('icacls', [file, '/deny', `${everyone}:(RD)`], { stdio: 'ignore' });
    try {
      h = harness([]);
      expect(await openCoreProject({ kind: 'core', path: picked })).toMatchObject({ success: false, errorCode: 'FILE_UNREADABLE', error: expect.stringContaining('this account is not allowed to read it') });
    } finally {
      execFileSync('icacls', [file, '/remove:d', everyone], { stdio: 'ignore' });
    }
  }, 20_000);

  it('core to core: closes the open core project (its commit event), cleans up, no engine swap', async () => {
    const [a, ra] = pkg('A.sasproject', 'u-a');
    const [b, rb] = pkg('B.sasproject', 'u-b');
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(ra) },
      { method: 'project.snapshot', reply: snapshotReply('u-a', 'A') },
      stop,
      { method: 'project.close', events: [committedEv], reply: closeOk },
      { method: 'project.open', params: { path: b }, reply: openReply(rb) },
      { method: 'project.snapshot', reply: snapshotReply('u-b', 'B') },
    ]);
    expect((await openCoreProject({ kind: 'core', path: a })).success).toBe(true);
    expect((await openCoreProject({ kind: 'core', path: b })).success).toBe(true);
    expect(h.calls.filter((c) => c === 'cleanupForSwitch')).toHaveLength(2);
    expect(getCurrentCoreProject()?.uuid).toBe('u-b');
    expect(h.engine.remaining()).toBe(0);
  });
});

describe('the extension in any ASCII case is a project (ruled 2026-12-22)', () => {
  it.each(['X.SASPROJECT', 'X.SasProject'])('%s opens under the name it has: nothing is renamed, nothing appended', async (file) => {
    const [picked, real] = pkg(file, 'u-x', 'X');
    h = harness([
      stop,
      { method: 'project.open', params: { path: picked }, reply: openReply(real) },
      { method: 'project.snapshot', reply: snapshotReply('u-x', 'X') },
    ]);
    const r = await openCoreProject({ kind: 'core', path: picked });
    expect(r).toMatchObject({ success: true, kind: 'core', projectId: `core:${real}`, projectPath: real });
    expect(path.basename(real)).toBe(file);
    expect(getCurrentCoreProject()).toMatchObject({ path: real, uuid: 'u-x', name: 'X' });
    expect(fs.readdirSync(path.dirname(picked)).filter((n) => n.startsWith('X.'))).toEqual([file]);
    expect(h.engine.remaining()).toBe(0);
  });
});

describe('B2: nothing closes until the checks pass', () => {
  it.each([
    ['another extension', 'Song.sasprojec', 'NOT_A_PACKAGE'],
    ['the extension alone', '.SASPROJECT', 'NOT_A_PACKAGE'],
    ['missing folder', 'Gone.sasproject', 'PROJECT_NOT_FOUND'],
    ['folder with no manifest', 'Empty.sasproject', 'NOT_A_PACKAGE'],
  ])('%s: refused, nothing closed, nothing sent', async (_label, name, code) => {
    if (name === 'Empty.sasproject') fs.mkdirSync(path.join(scratch, name));
    h = harness([]);
    const r = await openCoreProject({ kind: 'core', path: path.join(scratch, name) });
    expect(r).toMatchObject({ success: false, errorCode: code });
    expect(h.calls).toEqual([]);
    expect(h.engine.calls).toEqual([]);
  });

  it('a package in iCloud Drive is refused before the close', async () => {
    const cloud = path.join(scratch, 'home', 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'Beat.sasproject');
    writePackage(cloud, 'u-c', 'Beat');
    h = harness([]);
    expect(await openCoreProject({ kind: 'core', path: cloud })).toMatchObject({ success: false, errorCode: 'PROJECT_CLOUD_SYNCED' });
    expect(h.calls).toEqual([]);
  });

  it('the copies of a cloud project on this computer: the one that says it was copied from it and the one with its id, the last used first', async () => {
    const cloud = path.join(scratch, 'home', 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'Beat.sasproject');
    writePackage(cloud, 'u-c', 'Beat');
    h = harness([]);
    const add = (name: string, id: string, day: number, from?: string): string => {
      const [, real] = pkg(name, id);
      if (from) {
        const file = path.join(real, 'manifest.json');
        fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')) as object, copiedFrom: from }));
      }
      h.library.recordOpened(real, { uuid: id, name, tempo: 120 }, `2027-03-0${day}T00:00:00.000Z`);
      return real;
    };
    const same = add('Same.sasproject', 'u-c', 1);
    const copied = add('Copied.sasproject', 'u-new', 3, 'u-c');
    add('Other.sasproject', 'u-o', 4, 'u-x');
    const gone = add('Gone.sasproject', 'u-c', 5);
    fs.rmSync(gone, { recursive: true });
    h.library.recordOpened(cloud, { uuid: 'u-c', name: 'Beat', tempo: 120 }, '2027-03-06T00:00:00.000Z');
    expect((await localCopiesOf(cloud, 'u-c')).map((c) => c.path)).toEqual([copied, same]);
  });

  it('~/Documents with iCloud Desktop & Documents on is refused', async () => {
    const docs = path.join(scratch, 'home', 'Documents', 'D.sasproject');
    writePackage(docs, 'u-d', 'D');
    fs.mkdirSync(path.join(scratch, 'home', 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'Documents'), { recursive: true });
    h = harness([]);
    expect(await openCoreProject({ kind: 'core', path: docs })).toMatchObject({ errorCode: 'PROJECT_CLOUD_SYNCED' });
    expect(h.engine.calls).toEqual([]);
  });
});

(process.platform === 'win32' ? describe : describe.skip)('the folder that Studio is installed in, which every update empties', () => {
  const real = process.execPath;
  afterEach(() => { process.execPath = real; });

  it('takes no new project and no copy; one that lies there already opens', async () => {
    const studio = path.join(scratch, 'Studio');
    const [song, root] = pkg('Studio/Songs/Old.sasproject', 'u-old');
    process.execPath = path.join(studio, 'Studio.exe');
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(root) },
      { method: 'project.snapshot', reply: snapshotReply('u-old', 'Old') },
    ]);
    expect(await openCoreProject({ kind: 'core', path: song })).toMatchObject({ success: true });
    expect(h.toasts).toEqual([expect.objectContaining({ title: 'The next update deletes this project', duration: 0, action: { label: 'Save As…', id: 'save-as' } })]);
    expect(coreProjectStatus(getCurrentCoreProject()!)).toMatchObject({ banner: { title: 'The next update deletes this project' } });
    const said = { success: false, errorCode: 'PROJECT_FOLDER', error: expect.stringContaining('the next update deletes everything there') };
    expect(await newCoreProject({ name: 'New', folder: studio.toUpperCase() })).toMatchObject(said);
    expect(await saveCoreProjectAs(path.join(studio, 'Songs', 'Copy.sasproject'))).toMatchObject(said);
    expect(preflightCreateTarget(path.join(studio, 'Songs', 'New.sasproject'), scratch)).toMatchObject({ ok: false, errorCode: 'PROJECT_FOLDER' });
    expect(preflightCreateTarget(path.join(scratch, 'New.sasproject'), scratch)).toEqual({ ok: true });
    fs.mkdirSync(path.join(scratch, 'Studio 2'));
    expect(preflightCreateTarget(path.join(scratch, 'Studio 2', 'New.sasproject'), scratch)).toEqual({ ok: true });
    expect(getCurrentCoreProject()?.uuid).toBe('u-old');
    expect(h.engine.remaining()).toBe(0);
  });
});

describe('B2: a failure after the close rolls back', () => {

  it('project.open refuses (PROJECT_LOCKED) with nothing open before: refused, nothing to restore', async () => {
    const [picked] = pkg('L.sasproject', 'u-l');
    h = harness([stop, { method: 'project.open', reply: fail('PROJECT_LOCKED', 'locked by pid 1') }]);
    const r = await openCoreProject({ kind: 'core', path: picked });
    expect(r).toMatchObject({ success: false, errorCode: 'PROJECT_LOCKED', restored: false });
    expect(r.error).toMatch(/open somewhere else/);
    expect(h.calls).not.toContain('projectLoaded');
  });

  it('core to core: B refuses, A is reopened on the same engine', async () => {
    const [a, ra] = pkg('A.sasproject', 'u-a');
    const [b] = pkg('B.sasproject', 'u-b');
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(ra) },
      { method: 'project.snapshot', reply: snapshotReply('u-a', 'A') },
      stop,
      { method: 'project.close', reply: closeOk },
      { method: 'project.open', params: { path: b }, reply: fail('PROJECT_CLOUD_SYNCED') },
      { method: 'project.open', params: { path: ra }, reply: openReply(ra) },
      { method: 'project.snapshot', reply: snapshotReply('u-a', 'A') },
    ]);
    await openCoreProject({ kind: 'core', path: a });
    const r = await openCoreProject({ kind: 'core', path: b });
    expect(r).toMatchObject({ success: false, errorCode: 'PROJECT_CLOUD_SYNCED', restored: true });
    expect(getCurrentCoreProject()?.uuid).toBe('u-a');
    expect(h.engine.remaining()).toBe(0);
  });

  it.each([
    ['PROJECT_INVALID', 'PROJECT_INVALID {"path":"project.json","pointer":"","why":"not JSON"}', 'This project is damaged: its file project.json is missing or cannot be read. Nothing in it was changed.'],
    ['BLOB_MISSING', 'BLOB_MISSING', 'This project is damaged and cannot be read. Nothing in it was changed.'],
    ['PROJECT_SCHEMA_UNSUPPORTED', 'PROJECT_SCHEMA_UNSUPPORTED {"found":9}', 'cannot read this project. If a newer version saved it, update the app and open it again.'],
    ['SOMETHING_ELSE', 'as the engine said it', 'as the engine said it'],
  ])('a refused open is told in words: %s', (code, said, words) => {
    expect(describeOpenFailure(code, said)).toContain(words);
    expect(describeOpenFailure(code, said)).not.toContain('{');
  });

  it('the snapshot fails after the open: the package is closed again, then the rollback runs', async () => {
    const [picked, real] = pkg('S.sasproject', 'u-s');
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(real) },
      { method: 'project.snapshot', reply: fail('ENGINE_ERROR', 'gone') },
      { method: 'project.close', reply: closeOk },
    ]);
    const r = await openCoreProject({ kind: 'core', path: picked });
    expect(r).toMatchObject({ success: false, restored: false });
    expect(h.engine.remaining()).toBe(0);
    expect(getCurrentCoreProject()).toBeNull();
  });

  it.each([
    ['REPLY_SHAPE', ok({ success: true, seq: 'four' })],
    ['RPC_TIMEOUT', fail('RPC_TIMEOUT', 'Request timeout: project.open')],
  ])('S-C: a fate-unknown open (%s) is closed on the core before the rollback, never adopted', async (code, reply) => {
    const [picked] = pkg('O.sasproject', 'u-o');
    h = harness([stop, { method: 'project.open', reply }, { method: 'project.close', reply: closeOk }]);
    expect(await openCoreProject({ kind: 'core', path: picked })).toMatchObject({ success: false, errorCode: code });
    expect(getCurrentCoreProject()).toBeNull();
    expect(h.engine.remaining()).toBe(0);
  });
});

describe('modes, notices and banners (S2, S3)', () => {
  it('a newer-format package opens read-only: the notice toasts once and save and Save As refuse up front', async () => {
    const [picked, real] = pkg('N.sasproject', 'u-n');
    const notice = { kind: 'formatNewer', found: 9, supported: 6 };
    h = harness([
      stop,
      { method: 'project.open', events: [{ name: 'projectNotice', params: notice }], reply: openReply(real, { mode: 'reader', notices: [notice] }) },
      { method: 'project.snapshot', reply: snapshotReply('u-n', 'N', { mode: 'reader', readOnly: 'reader mode: newer' }) },
    ]);
    expect(await openCoreProject({ kind: 'core', path: picked })).toMatchObject({ success: true, readOnly: true });
    expect(h.toasts.map((t) => t.title)).toEqual(['Opened read-only']);
    expect(await saveCoreProject()).toMatchObject({ success: false, errorCode: 'READ_ONLY' });
    expect(await saveCoreProjectAs(path.join(scratch, 'Copy.sasproject'))).toMatchObject({ success: false, errorCode: 'READ_ONLY' });
    expect(h.engine.remaining()).toBe(0);
  });

  it.each([
    ['manifest.prev.json', 'the damaged save is still there'],
    ['manifest.json', 'the older save is the current one again'],
  ])('a save that was damaged: said once, with the time of the save that is open, until it is closed (%s: %s)', async (file) => {
    const [picked, real] = pkg('F.sasproject', 'u-f');
    const manifest = JSON.parse(fs.readFileSync(path.join(real, 'manifest.json'), 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(path.join(real, file), JSON.stringify({ ...manifest, generation: 2, savedAt: '2026-11-04T16:05:00Z' }));
    const notice = { kind: 'fellBack', generation: 2 };
    h = harness([
      stop,
      { method: 'project.open', events: [{ name: 'projectNotice', params: notice }], reply: openReply(real, { notices: [notice] }) },
      { method: 'project.snapshot', reply: snapshotReply('u-f', 'F') },
    ]);
    expect(await openCoreProject({ kind: 'core', path: picked })).toMatchObject({ success: true, readOnly: false });
    const when = new Date('2026-11-04T16:05:00Z').toLocaleString('en-US', { month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const message = expect.stringContaining(`The last save of this project was damaged. ${APP_DISPLAY_NAME} opened the one before it, from ${when}. `) as unknown;
    expect(h.toasts).toEqual([expect.objectContaining({ type: 'warning', title: 'The last save was damaged', message, duration: 0 })]);
    expect(coreProjectStatus(getCurrentCoreProject()!)).toMatchObject({ readOnly: false, notices: [{ kind: 'fellBack', banner: { message } }] });
  });

  it('an engine that writes the older save again while it opens: the time said is the older save\'s, not that of the open', async () => {
    const [picked, real] = pkg('W.sasproject', 'u-w');
    const file = path.join(real, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    const save = (name: string, generation: number, savedAt: string): void => fs.writeFileSync(path.join(real, name), JSON.stringify({ ...manifest, generation, savedAt }));
    save('manifest.prev.json', 4, '2026-11-04T16:05:00Z');
    save('manifest.json', 5, '2026-11-05T10:00:00Z');
    h = harness([
      stop,
      { method: 'project.open', reply: async () => { save('manifest.json', 6, '2026-12-31T12:00:00Z'); return openReply(real, { notices: [{ kind: 'fellBack', generation: 6 }] }); } },
      { method: 'project.snapshot', reply: snapshotReply('u-w', 'W') },
    ]);
    expect(await openCoreProject({ kind: 'core', path: picked })).toMatchObject({ success: true });
    expect(coreProjectStatus(getCurrentCoreProject()!)).toMatchObject({ notices: [{ kind: 'fellBack', notice: { savedAt: '2026-11-04T16:05:00Z' } }] });
  });

  it('the files of the damaged save, when the engine kept them: said with for how long, and a button shows their folder', async () => {
    const [picked, real] = pkg('K.sasproject', 'u-k');
    const notice = { kind: 'fellBack', generation: 2, keptAside: ['trash/project.json.1798160000', 'trash/manifest.json.1798160000'] };
    h = harness([
      stop,
      { method: 'project.open', events: [{ name: 'projectNotice', params: notice }], reply: openReply(real, { notices: [notice] }) },
      { method: 'project.snapshot', reply: snapshotReply('u-k', 'K') },
    ]);
    expect(await openCoreProject({ kind: 'core', path: picked })).toMatchObject({ success: true, readOnly: false });
    const trash = path.join(real, 'trash');
    expect(h.toasts).toEqual([expect.objectContaining({
      title: 'The last save was damaged',
      message: expect.stringMatching(/ Look whether your last changes are there\. What could be copied of the damaged save is in the project's trash folder for 30 days, or until you empty the trash\.$/),
      duration: 0,
      action: { label: SYSTEM_WORDS.reveal, id: 'show-folder', path: trash },
    })]);
    expect(coreProjectStatus(getCurrentCoreProject()!)).toMatchObject({ notices: [{ kind: 'fellBack', notice: { keptIn: trash } }] }); // an agent reads the folder there
    for (const keptAside of [undefined, []]) {
      const banner = noticeBanner({ kind: 'fellBack', generation: 2, keptAside });
      expect(banner?.message).toMatch(/Look whether your last changes are there\.$/);
      expect(banner).not.toHaveProperty('folder');
    }
  });

  it.each([[1, '1 edit'], [12, '12 edits']])('a damaged save, and the engine took %i later edit(s) from the log: the notice says so', async (replayed, words) => {
    const [picked, real] = pkg('K.sasproject', 'u-k');
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(real, { replayed, notices: [{ kind: 'fellBack', generation: 2 }, { kind: 'repaired', why: 'x' }] }) },
      { method: 'project.snapshot', reply: snapshotReply('u-k', 'K') },
    ]);
    expect(await openCoreProject({ kind: 'core', path: picked })).toMatchObject({ success: true });
    expect(h.toasts).toContainEqual(expect.objectContaining({ message: expect.stringMatching(new RegExp(`opened the one before it, and brought back ${words} made after it\\. Look whether`)) }));
  });

  it('a damaged save whose time is not known: the same sentence without one', () => {
    expect(noticeBanner({ kind: 'fellBack', generation: 2 })?.message).toMatch(/opened the one before it\. /);
  });

  it('writeFailed: read-only from then on; the banner names the cause and Save As as the way out; a refused Save As is told', async () => {
    const [picked, real] = pkg('W.sasproject', 'u-w');
    // S-572: the Save As is asked of the core (l2-package 7642c50 refuses a copy after a failed write)
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(real) },
      { method: 'project.snapshot', reply: snapshotReply('u-w', 'W') },
      { method: 'project.saveAs', reply: fail('READ_ONLY', 'The project is read-only: a write failed: ENOSPC') },
    ]);
    await openCoreProject({ kind: 'core', path: picked });
    h.engine.emit({ name: 'projectNotice', params: { kind: 'writeFailed', op: 'commit', why: 'ENOSPC', unsaved: [{ seq: 10, command: 'track.setVolume' }] } });
    const cur = getCurrentCoreProject()!;
    expect(cur.readOnly).toBe(true);
    const last = h.toasts[h.toasts.length - 1];
    expect(last).toMatchObject({ type: 'error', title: "Changes can't be saved", message: expect.stringMatching(/^The disk is full\. Your last change is still here, but not saved\. Before you close this project, use Save As…/) });
    expect(last.message).not.toMatch(/reopen/);
    expect(coreBindingState(cur, true).boundProject.banner?.message).toBe(last.message);
    expect(await saveCoreProjectAs(path.join(scratch, 'X.sasproject'))).toMatchObject({ errorCode: 'READ_ONLY' });
  });

  describe('the last changes are in memory only, because a write failed', () => {
    const NOTE = { name: 'projectNotice', params: { kind: 'writeFailed', op: 'append', why: 'No space left on device (os error 28)', unsaved: [{ seq: 10, command: 'track.setVolume' }] } };
    const stuck = (readOnly: string | null = 'a write failed: No space left on device (os error 28)'): Step => ({ method: 'project.snapshot', reply: snapshotReply('u-w', 'W', { readOnly }) });
    const REFUSED = { success: false, errorCode: 'OUTGOING_UNSAVED', error: 'The last change to "W" is not saved, because the disk is full. Nothing was closed. Save As… keeps it: choose a place with free space. Or make room on this disk first, then Save As… works here too.' };
    const DROPPED = { projectName: 'W', changes: 1, cause: 'disk-full' };
    const opened = async (...then: Step[]): Promise<{ there: string; other: string }> => {
      const [picked, real] = pkg('W.sasproject', 'u-w');
      const [other, otherReal] = pkg('Other.sasproject', 'u-o');
      h = harness([stop, { method: 'project.open', reply: openReply(real) }, { method: 'project.snapshot', reply: snapshotReply('u-w', 'W') }, ...then,
        { method: 'project.open', reply: openReply(otherReal) }, { method: 'project.snapshot', reply: snapshotReply('u-o', 'Other') }]);
      await openCoreProject({ kind: 'core', path: picked });
      h.engine.emit(NOTE);
      return { there: real, other };
    };

    it('neither another project nor New nor a close leaves them unasked: nothing is stopped or closed', async () => {
      const { there, other } = await opened(stuck(), stuck(), stuck(), stuck());
      const loads: boolean[] = [];
      expect(await openCoreProject({ kind: 'core', path: other }, { broadcastLoadingState: (on) => loads.push(on) })).toEqual(REFUSED);
      expect(loads).toEqual([true, false]);
      expect(await newCoreProject({ name: 'Next', folder: scratch })).toEqual(REFUSED);
      const prepare = jest.fn(async () => ({ ok: true as const, path: other }));
      expect(await openPreparedCoreProject(prepare)).toEqual(REFUSED);
      expect(prepare).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(scratch, 'Next.sasproject'))).toBe(false);
      expect(await closeCoreProject()).toEqual(REFUSED);
      expect(h.engine.calls.slice(3).map(({ method }) => method)).toEqual(['project.snapshot', 'project.snapshot', 'project.snapshot', 'project.snapshot']);
      expect(getCurrentCoreProject()?.path).toBe(there);
    });

    it.each<[string, () => void]>([
      ['says that it cannot answer now', () => undefined],
      ['says nothing at all', () => { h.engine.coreProjectSnapshot = () => new Promise(() => undefined); }],
    ])('an engine that is there and %s still has them: nothing is closed unasked', async (_, how) => {
      await opened({ method: 'project.snapshot', reply: fail('RPC_TIMEOUT', 'no answer') });
      how();
      expect(await closeCoreProject()).toEqual(REFUSED);
    });

    it('an engine whose process is gone has nothing to keep: the project closes', async () => {
      await opened({ method: 'project.snapshot', reply: fail('NOT_CONNECTED', 'no engine') }, { method: 'project.close', reply: ok({ success: true }) });
      tellEngineGone();
      expect(await closeCoreProject()).toMatchObject({ success: true });
    });

    it.each([ok({ success: true }), ok({ success: true, saved: false, failed: 'ENOSPC', unsavedCount: 1 })])('goes on without them when it is told to, and says what was given up: %j', async (reply) => {
      const { other } = await opened(stuck(), stop, { method: 'project.close', reply });
      expect(await openCoreProject({ kind: 'core', path: other }, { discardUnsaved: true })).toMatchObject({ success: true, projectName: 'Other', dropped: DROPPED });
      expect(h.engine.remaining()).toBe(0);
      expect(h.toasts.map(({ title }) => title)).not.toContain('Closed without saving');
    });

    it.each([[true, 'Lab tries again every few seconds.'], [false, 'Before you close this project, use Save As…']])('an engine that tries again (likely to help: %s): Save reaches it, and once it could write the project is as before', async (retryable, words) => {
      await opened({ method: 'project.save', reply: fail('SAVE_WRITE_FAILED', 'raw words') });
      expect(await saveCoreProject()).toMatchObject({ errorCode: 'READ_ONLY' });
      expect(h.engine.calls.slice(3)).toEqual([]);
      h.engine.emit({ ...NOTE, params: { ...NOTE.params, retryable } });
      expect(h.toasts.at(-1)).toMatchObject({ key: 'project-write', message: expect.stringContaining(words) });
      expect(await saveCoreProject()).toMatchObject({ success: false, error: expect.stringMatching(/^The disk is full, and this project/) });
      expect(getCurrentCoreProject()?.readOnly).toBe(true);
      h.engine.emit({ name: 'projectNotice', params: { kind: 'writeResumed' } });
      expect(getCurrentCoreProject()).toMatchObject({ readOnly: false, readOnlyWhy: null, notices: [] });
      expect(coreBindingState(getCurrentCoreProject()!, true).boundProject.banner ?? null).toBeNull();
      expect(h.toasts.at(-1)).toMatchObject({ key: 'project-write', type: 'success', title: 'Saved now' });
      const told = h.toasts.length;
      h.engine.emit({ name: 'projectNotice', params: { kind: 'writeResumed' } });
      expect(h.toasts).toHaveLength(told);
    });

    it('a close that may give them up says so', async () => {
      await opened(stuck(), { method: 'project.close', reply: ok({ success: true }) });
      expect(await closeCoreProject({ discardUnsaved: true })).toMatchObject({ success: true, saved: false, message: 'The last change to "W" is not saved, because the disk is full.', dropped: DROPPED });
      expect(getCurrentCoreProject()).toBeNull();
    });

    it.each([['an engine that was started again has them no more', fail('NO_PROJECT')], ['one that can write again saves them at the close', null]])('%s: nothing is in the way', async (_what, reply) => {
      const { other } = await opened(reply ? { method: 'project.snapshot', reply } : stuck(null), stop, { method: 'project.close', reply: ok({ success: true, saved: true }) });
      const done = await openCoreProject({ kind: 'core', path: other });
      expect(done).toMatchObject({ success: true, projectName: 'Other' });
      expect(done).not.toHaveProperty('dropped');
    });
  });

  it('S-572: after a writeFailed, Save says why and offers Save As; Save As is asked of the core and its refusal is worded; the telling is logged', async () => {
    const [picked, real] = pkg('W2.sasproject', 'u-w2');
    const dst = path.join(scratch, 'W2 copy.sasproject');
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(real) },
      { method: 'project.snapshot', reply: snapshotReply('u-w2', 'W2') },
      { method: 'project.saveAs', params: { path: dst }, reply: fail('READ_ONLY', 'The project is read-only: a write failed: : not a truth-file path') },
    ]);
    await openCoreProject({ kind: 'core', path: picked });
    const logs = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    h.engine.emit({
      name: 'projectNotice',
      params: { kind: 'writeFailed', op: 'commit', why: ': not a truth-file path', unsaved: [{ seq: 81, command: 'slot.insert' }, { seq: 82, command: 'meta.patch' }] },
    });
    // told once, as a toast AND in the log
    expect(h.toasts.filter((t) => t.title === "Changes can't be saved")).toHaveLength(1);
    expect(logs.mock.calls.some((c) => /\[CoreProject\] told \(error\): Changes can't be saved/.test(String(c[0])))).toBe(true);
    // Save: why, then the way out
    const save = await saveCoreProject();
    expect(save).toMatchObject({ success: false, errorCode: 'READ_ONLY' });
    expect(save.error).toBe("This project can't be saved: it is read-only (a write failed: : not a truth-file path). Use Save As… to write a copy.");
    // the dialog may be shown (the core is asked), and its refusal names the copy and the edits in memory
    expect(coreSaveAsRefusal()).toBeNull();
    const as = await saveCoreProjectAs(dst);
    expect(as).toMatchObject({ success: false, errorCode: 'READ_ONLY' });
    expect(as.error).toMatch(/^Save As could not write a copy: after a failed write the new engine refuses every write, a copy included \(a write failed: : not a truth-file path\)\. 2 edits are only in memory: closing the project loses them\.$/);
    expect(getCurrentCoreProject()).toMatchObject({ readOnly: true, path: real });
    expect(h.engine.remaining()).toBe(0);
  });

  it('S-572: a read-only state the core never copies refuses Save As before the dialog, and Save says Save As cannot help', async () => {
    const [picked, real] = pkg('R2.sasproject', 'u-r2');
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(real, { mode: 'reader' }) },
      { method: 'project.snapshot', reply: snapshotReply('u-r2', 'R2', { mode: 'reader', readOnly: 'reader mode: newer' }) },
    ]);
    await openCoreProject({ kind: 'core', path: picked });
    expect(coreSaveAsRefusal()).toMatchObject({ success: false, errorCode: 'READ_ONLY', error: expect.stringMatching(/can't be copied with Save As/) });
    expect((await saveCoreProject()).error).toBe("This project can't be saved: it is read-only (reader mode: newer). Save As can't copy it either.");
    expect(h.engine.remaining()).toBe(0);
  });

  it('upgradeCommitFailed: Save As is the way out; after it the banner clears (S3)', async () => {
    const [picked, real] = pkg('U.sasproject', 'u-u');
    const dst = path.join(scratch, 'U copy.sasproject');
    const notice = { kind: 'upgradeCommitFailed', why: 'EROFS' };
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(real, { mode: 'readOnly', notices: [notice] }) },
      { method: 'project.snapshot', reply: snapshotReply('u-u', 'U', { mode: 'readOnly', readOnly: 'upgradeCommitFailed' }) },
      {
        method: 'project.saveAs',
        events: [committedEv, { name: 'projectNotice', params: { kind: 'savedAs', path: dst, from: real, projectId: 'u-copy' } }],
        reply: () => {
          writePackage(dst, 'u-copy', 'U');
          return Promise.resolve(ok({ success: true, path: dst, projectId: 'u-copy', committed: { generation: 1, lastSeq: 4 }, fallback: false }));
        },
      },
      { method: 'project.snapshot', reply: snapshotReply('u-copy', 'U') },
    ]);
    await openCoreProject({ kind: 'core', path: picked });
    expect(coreBindingState(getCurrentCoreProject()!, true).boundProject.banner?.message).toMatch(/Save As/);
    expect(await saveCoreProjectAs(dst)).toMatchObject({ success: true });
    const cur = getCurrentCoreProject()!;
    expect(cur).toMatchObject({ readOnly: false, mode: 'readWrite', uuid: 'u-copy' });
    expect(coreBindingState(cur, true).boundProject.banner).toBeNull();
    expect(cur.notices.map((n) => n.kind)).toEqual([]);
  });
});

describe('new, save, save as, close', () => {
  it('newCoreProject creates <default folder>/Untitled.sasproject through project.new', async () => {
    const folder = path.join(scratch, 'Music', 'Signals and Sorcery');
    const target = path.join(folder, 'Untitled.sasproject');
    h = harness([
      stop,
      { method: 'project.new', params: { name: 'Untitled', path: target }, reply: openReply(target) },
      { method: 'project.snapshot', reply: snapshotReply('u-new', 'Untitled') },
    ]);
    expect(await newCoreProject()).toMatchObject({ success: true, projectId: `core:${target}` });
    expect(h.library.get(target)).toMatchObject({ uuid: 'u-new', name: 'Untitled', updatedAt: null });
  });

  it('a taken name gets a numbered folder', async () => {
    const folder = path.join(scratch, 'Music', 'Signals and Sorcery');
    fs.mkdirSync(path.join(folder, 'Untitled.sasproject'), { recursive: true });
    const target = path.join(folder, 'Untitled 2.sasproject');
    h = harness([stop, { method: 'project.new', params: { name: 'Untitled', path: target }, reply: openReply(target) }, { method: 'project.snapshot', reply: snapshotReply('u-2', 'Untitled') }]);
    expect((await newCoreProject()).projectPath).toBe(target);
  });

  it('save: project.save; SAVE_NOTHING_TO_SAVE is success; SAVE_WRITE_FAILED is reported', async () => {
    const [picked, real] = pkg('S.sasproject', 'u-s');
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(real) },
      { method: 'project.snapshot', reply: snapshotReply('u-s', 'S') },
      { method: 'project.save', params: {}, events: [committedEv], reply: saveOk },
      { method: 'project.save', reply: ok({ success: false, errorCode: 'SAVE_NOTHING_TO_SAVE' }) },
      { method: 'project.save', reply: ok({ success: false, errorCode: 'SAVE_WRITE_FAILED', why: 'a write failed: EROFS' }) },
    ]);
    await openCoreProject({ kind: 'core', path: picked });
    expect(await saveCoreProject()).toMatchObject({ success: true, nothingToSave: false, filePath: real });
    expect(await saveCoreProject()).toMatchObject({ success: true, nothingToSave: true });
    expect(await saveCoreProject()).toMatchObject({ success: false, errorCode: 'SAVE_WRITE_FAILED' });
  });

  it('save as: the copy gets its own row, id and cloud key; the source keeps its row', async () => {
    const [picked, real] = pkg('Src.sasproject', 'u-src', 'Src');
    const dst = path.join(scratch, 'Copy.sasproject');
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(real) },
      { method: 'project.snapshot', reply: snapshotReply('u-src', 'Src') },
      {
        method: 'project.saveAs',
        params: { path: dst },
        events: [committedEv, { name: 'projectNotice', params: { kind: 'savedAs', path: dst, from: real, projectId: 'u-copy' } }],
        reply: () => {
          writePackage(dst, 'u-copy', 'Src');
          return Promise.resolve(ok({ success: true, path: dst, projectId: 'u-copy', committed: { generation: 1, lastSeq: 4 }, fallback: false }));
        },
      },
      { method: 'project.snapshot', reply: snapshotReply('u-copy', 'Src') },
    ]);
    await openCoreProject({ kind: 'core', path: picked });
    const before = coreBindingState(getCurrentCoreProject()!, true).boundProject.documentId;
    expect(await saveCoreProjectAs(dst)).toEqual({ success: true, projectId: `core:${dst}`, bindingRevision: currentBindingRevision(), filePath: dst });
    expect(getCurrentCoreProject()).toMatchObject({ id: `core:${dst}`, uuid: 'u-copy', path: dst });
    // The core's savedAs event (sent before the reply) is the reply's business, never a kept notice.
    expect(getCurrentCoreProject()!.notices.map((n) => n.kind)).toEqual([]);
    expect(coreBindingState(getCurrentCoreProject()!, true).boundProject.documentId).not.toBe(before);
    expect(h.library.get(real)?.uuid).toBe('u-src');
    expect(h.library.get(dst)?.uuid).toBe('u-copy');
    expect(h.calls[h.calls.length - 1]).toBe(`switched:core:${dst}`);
  });

  it('save as with files gone: refused by name, then saved without them, and told once with how far Undo goes', async () => {
    const [picked, real] = pkg('Src.sasproject', 'u-src', 'Src');
    const dst = path.join(scratch, 'Copy.sasproject');
    const missing = [{ file: 'audio/a.wav', scene: 'Verse', track: 'Keys', trackId: 't1', clip: 'c1' }];
    const refuse = (errorCode: string, details: Record<string, unknown>): Step => ({ method: 'project.saveAs', params: { path: dst }, reply: { ...fail(errorCode, `raw ${errorCode}`), details } as BridgeResult<unknown> });
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(real) },
      { method: 'project.snapshot', reply: snapshotReply('u-src', 'Src') },
      refuse('SAVE_AS_SOUNDS_MISSING', { missing }),
      refuse('SAVE_AS_NO_SPACE', { neededBytes: 3e9, freeBytes: 1e9 }),
      refuse('FILE_UNREADABLE', { retryable: true }),
      { ...refuse('SAVE_AS_CANCELLED', {}), params: { path: dst, cancelToken: 'copy-1' } },
      refuse('SAVE_AS_TIMEOUT', {}),
      {
        method: 'project.saveAs',
        params: { path: dst, leaveOut: true },
        reply: () => {
          writePackage(dst, 'u-copy', 'Src');
          return Promise.resolve(ok({ success: true, path: dst, projectId: 'u-copy', committed: { generation: 1, lastSeq: 4 }, fallback: false, fromSession: true, leftOut: missing, undoMissing: ['audio/b.wav'] }));
        },
      },
      { method: 'project.snapshot', reply: snapshotReply('u-copy', 'Src') },
    ]);
    await openCoreProject({ kind: 'core', path: picked });
    expect(await saveCoreProjectAs(dst)).toEqual({ success: false, errorCode: 'SAVE_AS_SOUNDS_MISSING', missing, error: expect.stringContaining('an audio clip on "Keys" in "Verse"') });
    expect((await saveCoreProjectAs(dst)).error).toMatch(/It needs about 3\.0 GB, and only 1\.0 GB is free/);
    expect(await saveCoreProjectAs(dst)).toMatchObject({ errorCode: 'FILE_UNREADABLE', retryable: true, error: expect.stringMatching(/could not be read just now/) });
    expect(await saveCoreProjectAs(dst, { cancelToken: 'copy-1' })).toEqual({ success: false, errorCode: 'SAVE_AS_CANCELLED', error: 'Nothing was saved: Save As was cancelled.' });
    expect((await saveCoreProjectAs(dst)).error).toMatch(/the drive stopped taking or giving data for ten minutes/);
    expect(getCurrentCoreProject()).toMatchObject({ uuid: 'u-src' });
    expect(h.toasts).toEqual([]);
    expect(await saveCoreProjectAs(dst, { leaveOut: true })).toMatchObject({ success: true, fromSession: true, leftOut: missing, undoMissing: ['audio/b.wav'] });
    expect(h.toasts).toEqual([expect.objectContaining({ type: 'warning', message: expect.stringMatching(/Left out, .*"Keys".* Undo goes back to the first step that needs it, and no further\.$/) })]);
  });

  it('S7: the quit close waits for a Save As copy in flight', async () => {
    const [picked, real] = pkg('Src.sasproject', 'u-src', 'Src');
    const dst = path.join(scratch, 'Slow.sasproject');
    let finishCopy: () => void = () => undefined;
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(real) },
      { method: 'project.snapshot', reply: snapshotReply('u-src', 'Src') },
      {
        method: 'project.saveAs',
        reply: () =>
          new Promise((resolve) => {
            finishCopy = () => resolve(ok({ success: true, path: dst, projectId: 'u-slow', committed: { generation: 1, lastSeq: 4 }, fallback: false }));
          }),
      },
      { method: 'project.snapshot', reply: snapshotReply('u-slow', 'Src') },
      { method: 'project.close', reply: closeOk },
    ]);
    await openCoreProject({ kind: 'core', path: picked });
    const copying = saveCoreProjectAs(dst);
    await new Promise((r) => setTimeout(r, 0));
    expect(isCoreTransitionInFlight()).toBe(true);
    const quitting = closeCoreProject({ timeoutMs: 10_000, waitMs: 60_000 });
    await new Promise((r) => setTimeout(r, 0));
    expect(h.engine.calls.map((c) => c.method)).not.toContain('project.close');
    finishCopy();
    expect(await copying).toMatchObject({ success: true });
    expect(await quitting).toEqual({ success: true, acknowledged: true });
    expect(h.engine.remaining()).toBe(0);
  });

  it('S7: the copy lands after the project closed: the result says where the copy is, and nothing is switched', async () => {
    const [picked, real] = pkg('Src.sasproject', 'u-src', 'Src');
    const dst = path.join(scratch, 'Late.sasproject');
    let finishCopy: () => void = () => undefined;
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(real) },
      { method: 'project.snapshot', reply: snapshotReply('u-src', 'Src') },
      {
        method: 'project.saveAs',
        reply: () =>
          new Promise((resolve) => {
            finishCopy = () => resolve(ok({ success: true, path: dst, projectId: 'u-late', committed: { generation: 1, lastSeq: 4 }, fallback: false }));
          }),
      },
      { method: 'project.close', reply: closeOk },
    ]);
    await openCoreProject({ kind: 'core', path: picked });
    const copying = saveCoreProjectAs(dst);
    await new Promise((r) => setTimeout(r, 0));
    await closeCoreProject({ waitMs: 1 });
    finishCopy();
    const r = await copying;
    expect(r).toMatchObject({ success: false, errorCode: 'PROJECT_CHANGED', filePath: dst });
    expect(h.calls.filter((c) => c === `switched:core:${dst}`)).toEqual([]);
  });

  it('save as with replace: the flag reaches the core only when asked, and the copy takes the name', async () => {
    const [picked, real] = pkg('Src.sasproject', 'u-src', 'Src');
    const [, taken] = pkg('Taken.sasproject', 'u-old', 'Old one');
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(real) },
      { method: 'project.snapshot', reply: snapshotReply('u-src', 'Src') },
      // Without the word the core is sent the path alone (exact params), and answers that a project is there.
      { method: 'project.saveAs', params: { path: taken }, reply: fail('SAVE_AS_EXISTS') },
      {
        method: 'project.saveAs',
        params: { path: taken, replace: true },
        reply: () => {
          writePackage(taken, 'u-copy', 'Src');
          return Promise.resolve(ok({ success: true, path: taken, projectId: 'u-copy', committed: { generation: 1, lastSeq: 4 }, fallback: false, replaced: true }));
        },
      },
      { method: 'project.snapshot', reply: snapshotReply('u-copy', 'Src') },
    ]);
    await openCoreProject({ kind: 'core', path: picked });
    h.library.refreshFromPackage(taken); // the project at the name is in the library, as one the user had opened
    expect(h.library.get(taken)?.uuid).toBe('u-old');
    const plain = await saveCoreProjectAs(taken);
    expect(plain).toMatchObject({ success: false, errorCode: 'SAVE_AS_EXISTS', error: 'A project with that name already exists there.' });
    expect(plain.replaced).toBeUndefined();
    const r = await saveCoreProjectAs(taken, { replace: true });
    expect(r).toMatchObject({ success: true, filePath: taken, replaced: true });
    expect(getCurrentCoreProject()).toMatchObject({ path: taken, uuid: 'u-copy' });
    // The library holds the name once, as the copy: the replaced project's row is not left beside it.
    const rows = h.library.list().filter((row) => row.path === taken);
    expect(rows.map((row) => row.uuid)).toEqual(['u-copy']);
  });

  it.each([
    ['SAVE_AS_TARGET_OPEN', { path: 'x', why: 'the target is open (another process holds its lock)' }, /^That project is open in another window or app, so it was not replaced\. Close it there first, or choose another name\.$/],
    ['SAVE_AS_REPLACE_UNSUPPORTED', { path: 'x', why: 'this volume has no atomic swap: choose another name' }, /^A project can't be replaced safely on this disk or system yet, so nothing was changed\. Choose another name\.$/],
    ['PROJECT_FILESYSTEM', { path: 'x', fstype: 'msdos' }, /^This disk \(msdos\) can't hold a project you work on, so nothing was saved there\./],
    ['SAVE_AS_NOT_OPENED', { path: 'x', why: 'open failed', replaced: false, restored: true }, /^The copy could not be opened, so the project that was there was put back as it was\./],
  ])('save as with replace refused (%s): worded, and the open project stays the open one', async (errorCode, details, words) => {
    const [picked, real] = pkg('Src.sasproject', 'u-src', 'Src');
    const [, taken] = pkg('Taken.sasproject', 'u-old', 'Old one');
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(real) },
      { method: 'project.snapshot', reply: snapshotReply('u-src', 'Src') },
      { method: 'project.saveAs', params: { path: taken, replace: true }, reply: { ok: false, errorCode, error: `${errorCode} from the core`, details } },
    ]);
    await openCoreProject({ kind: 'core', path: picked });
    const r = await saveCoreProjectAs(taken, { replace: true });
    expect(r).toMatchObject({ success: false, errorCode });
    expect(r.error).toMatch(words);
    expect(r.replaced).toBeUndefined();
    expect(getCurrentCoreProject()).toMatchObject({ path: real, uuid: 'u-src' });
  });

  it('save as maps SAVE_AS_EXISTS and refuses a non-.sasproject target', async () => {
    const [picked, real] = pkg('Src.sasproject', 'u-src');
    h = harness([stop, { method: 'project.open', reply: openReply(real) }, { method: 'project.snapshot', reply: snapshotReply('u-src', 'Src') }, { method: 'project.saveAs', reply: fail('SAVE_AS_EXISTS') }]);
    await openCoreProject({ kind: 'core', path: picked });
    expect(await saveCoreProjectAs(path.join(scratch, 'x.sas'))).toMatchObject({ errorCode: 'NOT_A_PACKAGE' });
    expect(await saveCoreProjectAs(path.join(scratch, 'Taken.sasproject'))).toMatchObject({ error: 'A project with that name already exists there.' });
    expect(getCurrentCoreProject()?.path).toBe(real);
  });

  it('close: project.close (with its commit event); state and binding cleared', async () => {
    const [picked, real] = pkg('C.sasproject', 'u-c');
    h = harness([stop, { method: 'project.open', reply: openReply(real) }, { method: 'project.snapshot', reply: snapshotReply('u-c', 'C') }, { method: 'project.close', events: [committedEv], reply: closeOk }]);
    await openCoreProject({ kind: 'core', path: picked });
    expect(await closeCoreProject()).toEqual({ success: true, acknowledged: true });
    expect(getCurrentCoreProject()).toBeNull();
    expect(h.bindings[h.bindings.length - 1]).toBeNull();
    expect(await closeCoreProject()).toEqual({ success: true });
    expect(h.engine.remaining()).toBe(0);
  });

  it('S-502: the arrangement session hook hears the open (with the adopted state) and the close', async () => {
    const [picked, real] = pkg('A.sasproject', 'u-a');
    h = harness([stop, { method: 'project.open', reply: openReply(real) }, { method: 'project.snapshot', reply: snapshotReply('u-a', 'A') }, { method: 'project.close', events: [committedEv], reply: closeOk }]);
    const heard: Array<[string, string | undefined]> = [];
    h.deps.arrangementSession = (kind, state): void => {
      heard.push([kind, state?.uuid]);
    };
    await openCoreProject({ kind: 'core', path: picked });
    expect(heard).toEqual([['opened', 'u-a']]);
    await closeCoreProject();
    expect(heard).toEqual([['opened', 'u-a'], ['closed', undefined]]);
  });

  it('S-502: a throwing arrangement hook never fails the open', async () => {
    const [picked, real] = pkg('B.sasproject', 'u-b');
    h = harness([stop, { method: 'project.open', reply: openReply(real) }, { method: 'project.snapshot', reply: snapshotReply('u-b', 'B') }]);
    h.deps.arrangementSession = (): void => {
      throw new Error('boom');
    };
    await expect(openCoreProject({ kind: 'core', path: picked })).resolves.toMatchObject({ success: true });
  });

  it('S11: a close that hangs is cut at the bound, the state still clears, and no timer is left behind', async () => {
    const [picked, real] = pkg('H.sasproject', 'u-h');
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(real) },
      { method: 'project.snapshot', reply: snapshotReply('u-h', 'H') },
      { method: 'project.close', reply: () => new Promise(() => undefined) },
    ]);
    await openCoreProject({ kind: 'core', path: picked });
    jest.useFakeTimers();
    const closing = closeCoreProject({ timeoutMs: 10_000 });
    await jest.advanceTimersByTimeAsync(9_999);
    expect(getCurrentCoreProject()).not.toBeNull();
    await jest.advanceTimersByTimeAsync(1);
    expect(await closing).toMatchObject({ success: false, error: expect.stringMatching(/10000 ms/) });
    expect(getCurrentCoreProject()).toBeNull();
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe('the close is a barrier (doc 12 §8.1)', () => {
  it('refuses a stale tool request even when the project path is the same', async () => {
    const [a, ra] = pkg('NewOwner.sasproject', 'u-a');
    h = harness([stop, { method: 'project.open', reply: openReply(ra) },
      { method: 'project.snapshot', reply: snapshotReply('u-a', 'A') },
      { method: 'project.close', reply: closeOk }]);
    await openCoreProject({ kind: 'core', path: a });
    const cur = getCurrentCoreProject()!;
    expect(await closeCoreProject({ expected: { ...cur } })).toMatchObject({ success: false, errorCode: 'PROJECT_CHANGED' });
    expect(getCurrentCoreProject()).toBe(cur);
    expect(h.engine.remaining()).toBe(1);
  });

  it('bounds the wait for a hung explicit close on Quit without detaching the original request', async () => {
    const [a, ra] = pkg('Waiting.sasproject', 'u-a');
    h = harness([stop, { method: 'project.open', reply: openReply(ra) },
      { method: 'project.snapshot', reply: snapshotReply('u-a', 'A') },
      { method: 'project.close', reply: () => new Promise(() => undefined) }]);
    await openCoreProject({ kind: 'core', path: a });
    jest.useFakeTimers();
    const first = closeCoreProject({ timeoutMs: 12_000 });
    await jest.advanceTimersByTimeAsync(0);
    const quit = closeCoreProjectForQuit();
    await jest.advanceTimersByTimeAsync(10_000);
    expect(await quit).toMatchObject({ success: false, errorCode: 'CLOSE_IN_PROGRESS' });
    expect(isCoreProjectClosing()).toBe(true);
    await jest.advanceTimersByTimeAsync(2_000);
    expect(await first).toMatchObject({ success: false });
    expect(h.engine.calls.filter(c => c.method === 'project.close')).toHaveLength(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('leaves the recording and binding intact when explicit Close cannot reserve the project', async () => {
    const [a, ra] = pkg('Recording.sasproject', 'u-a');
    h = harness([stop, { method: 'project.open', reply: openReply(ra) },
      { method: 'project.snapshot', reply: snapshotReply('u-a', 'A') },
      { method: 'project.close', reply: closeOk }]);
    await openCoreProject({ kind: 'core', path: a });
    h.deps.reserveRecordingProjectChange = () => undefined;
    const before = getCurrentCoreProject();
    expect(await closeCoreProject()).toMatchObject({ success: false, errorCode: 'RECORDING_UNRESOLVED' });
    expect(getCurrentCoreProject()).toBe(before);
    expect(h.engine.remaining()).toBe(1);
    expect(isCoreProjectClosing()).toBe(false);
  });

  it('waits on the existing close during Quit without sending a second RPC or certifying a relaunch', async () => {
    let finish: (r: BridgeResult<unknown>) => void = () => undefined;
    const [a, ra] = pkg('Closing.sasproject', 'u-a');
    h = harness([stop, { method: 'project.open', reply: openReply(ra) },
      { method: 'project.snapshot', reply: snapshotReply('u-a', 'A') },
      { method: 'project.close', reply: () => new Promise(resolve => { finish = resolve; }) }]);
    await openCoreProject({ kind: 'core', path: a });
    const release = jest.fn();
    h.deps.reserveRecordingProjectChange = () => release;
    const first = closeCoreProject();
    await new Promise(r => setTimeout(r, 0));
    const quit = closeCoreProjectForQuit();
    await new Promise(r => setTimeout(r, 0));
    expect(release).not.toHaveBeenCalled();
    expect(h.engine.calls.filter(c => c.method === 'project.close')).toHaveLength(1);
    expect(getCurrentCoreProject()?.uuid).toBe('u-a');
    finish(ok({ success: true, saved: true }));
    expect(await first).toMatchObject({ success: true, saved: true });
    expect((await quit).saved).toBeUndefined();
    expect(release).toHaveBeenCalledTimes(1);
    expect(getCurrentCoreProject()).toBeNull();
  });

  it.each<[BridgeResult<unknown>, 'OUTGOING_UNCONFIRMED' | 'OUTGOING_UNSAVED']>([
    [fail('RPC_TIMEOUT'), 'OUTGOING_UNCONFIRMED'],
    [ok({ success: true, saved: null }), 'OUTGOING_UNCONFIRMED'],
    [ok({ success: true, saved: 'true' }), 'OUTGOING_UNCONFIRMED'],
    [ok({ success: true, saved: true, failed: '' }), 'OUTGOING_UNCONFIRMED'],
    [ok({ success: true, saved: true, code: 'EIO' }), 'OUTGOING_UNCONFIRMED'],
    [ok({ success: true, unsavedCount: 0 }), 'OUTGOING_UNCONFIRMED'],
    [ok({ success: false, errorCode: 'ENGINE_BUSY' }), 'OUTGOING_UNCONFIRMED'],
    [ok({ success: true, saved: false, failed: 'EIO', unsavedCount: 1 }), 'OUTGOING_UNSAVED'],
    [ok({ success: true, saved: true, refused: true }), 'OUTGOING_UNCONFIRMED'],
    [ok({ success: true, saved: true, unsavedCount: 1 }), 'OUTGOING_UNCONFIRMED'],
    [ok({ success: true, saved: true, warnings: [null] }), 'OUTGOING_UNCONFIRMED'],
    [ok({ success: true, saved: true, warnings: [{ code: 'SAVE_EDITS_PENDING' }] }), 'OUTGOING_UNSAVED'],
  ])('halts a switch before cleanup or adoption on %j', async (reply, errorCode) => {
    const [a, ra] = pkg('Old.sasproject', 'u-a');
    const [b, rb] = pkg('New.sasproject', 'u-b');
    h = harness([stop, { method: 'project.open', reply: openReply(ra) },
      { method: 'project.snapshot', reply: snapshotReply('u-a', 'A') },
      stop, { method: 'project.close', reply },
      { method: 'project.open', reply: openReply(rb) },
      { method: 'project.snapshot', reply: snapshotReply('u-b', 'B') }]);
    await openCoreProject({ kind: 'core', path: a });
    const loads: boolean[] = [];
    const switched = await openCoreProject({ kind: 'core', path: b }, { broadcastLoadingState: v => loads.push(v) });
    expect(switched).toMatchObject({ success: false, errorCode });
    expect(loads).toEqual([true, false]);
    expect(h.calls.filter(c => c === 'cleanupForSwitch')).toHaveLength(1);
    expect(h.engine.remaining()).toBe(2);
    expect(getCurrentCoreProject()).toBeNull();
    expect(isCoreProjectClosing()).toBe(false);
  });

  it('does not let a fresh New bypass a lost close response from the same client', async () => {
    const [a, ra] = pkg('Old.sasproject', 'u-a');
    h = harness([stop, { method: 'project.open', reply: openReply(ra) },
      { method: 'project.snapshot', reply: snapshotReply('u-a', 'A') },
      stop, { method: 'project.close', reply: fail('RPC_TIMEOUT') },
      { method: 'project.new', reply: fail('UNEXPECTED') }]);
    await openCoreProject({ kind: 'core', path: a });
    const folder = path.join(scratch, 'SecondAttempt');
    const seed = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
    h.deps.seedNewProject = seed;
    expect(await newCoreProject()).toMatchObject({ success: false, errorCode: 'OUTGOING_UNCONFIRMED' });
    expect(await newCoreProject({ folder })).toMatchObject({ success: false, errorCode: 'OUTGOING_UNCONFIRMED' });
    expect(fs.existsSync(folder)).toBe(false);
    expect(seed).not.toHaveBeenCalled();
    expect(h.engine.remaining()).toBe(1);
  });

  it('ENGINE_BUSY on close is reported once, never re-sent; the closing flag spans the close', async () => {
    const [picked, real] = pkg('B.sasproject', 'u-b');
    let closingDuring: boolean | null = null;
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(real) },
      { method: 'project.snapshot', reply: snapshotReply('u-b', 'B') },
      {
        method: 'project.close',
        reply: () => {
          closingDuring = isCoreProjectClosing();
          return Promise.resolve(fail('ENGINE_BUSY', 'draining'));
        },
      },
    ]);
    await openCoreProject({ kind: 'core', path: picked });
    expect(isCoreProjectClosing()).toBe(false);
    expect(await closeCoreProject({ timeoutMs: 10_000 })).toMatchObject({ success: false });
    expect(closingDuring).toBe(true);
    expect(isCoreProjectClosing()).toBe(false);
    expect(h.engine.calls.filter((c) => c.method === 'project.close')).toHaveLength(1);
    expect(getCurrentCoreProject()).toBeNull();
  });

  it('the client never auto-retries a lifecycle method on ENGINE_BUSY', () => {
    for (const m of ['project.close', 'project.open', 'project.new', 'project.saveAs']) {
      expect(AUTO_RETRIED_ENGINE_METHODS.has(m)).toBe(false);
    }
  });
});

describe('the library index from the session (S4, S5, S8, N2)', () => {
  it('S-496 (D-350, supersedes S4\'s path key): the cloud join key is project.id; a copy sharing the uuid is the core\'s to re-identify', () => {
    // Two Finder copies share a uuid until the core re-identifies one at its first read-write open (D32); the app takes
    // the id the snapshot serves and never derives one from the path (core-project-identity.s496.test.ts covers both).
    expect(effectiveDocumentId({ uuid: 'same' })).toBe('same');
  });

  it('S8: commit refreshes are throttled to one per window (one trailing); N2: a removed row stays removed through the close', async () => {
    const [picked, real] = pkg('T.sasproject', 'u-t', 'T');
    h = harness([stop, { method: 'project.open', reply: openReply(real) }, { method: 'project.snapshot', reply: snapshotReply('u-t', 'T') }, { method: 'project.close', reply: closeOk }]);
    await openCoreProject({ kind: 'core', path: picked });
    jest.useFakeTimers();
    writePackage(real, 'u-t', 'T renamed', '2026-11-05T12:00:05Z');
    clock += 2_000;
    h.engine.emit(committedEv);
    h.engine.emit(committedEv);
    expect(h.library.get(real)?.name).toBe('T');
    expect(jest.getTimerCount()).toBe(1);
    clock += COMMIT_REFRESH_MIN_INTERVAL_MS;
    await jest.advanceTimersByTimeAsync(COMMIT_REFRESH_MIN_INTERVAL_MS);
    expect(h.library.get(real)?.name).toBe('T renamed');
    expect(getCurrentCoreProject()?.name).toBe('T renamed');
    expect(removeCoreProjectFromList(real)).toEqual({ success: true });
    writePackage(real, 'u-t', 'T again', '2026-11-05T12:10:00Z');
    jest.useRealTimers();
    await closeCoreProject();
    expect(h.library.get(real)).toBeNull();
  });

  it('S5 + re-read S-E: the first list answers at once; ONE rebuild runs after it and the list is told to reload', async () => {
    const folder = path.join(scratch, 'Music', 'Signals and Sorcery');
    writePackage(path.join(folder, 'Copied In.sasproject'), 'u-in', 'Copied In');
    h = harness([]);
    const rebuild = jest.spyOn(h.library, 'rebuild');
    expect(listCoreAwareProjects([])).toEqual([]); // no rebuild on the IPC path
    expect(rebuild).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 5));
    expect(rebuild).toHaveBeenCalledTimes(1);
    expect(h.libraryChanged()).toBe(1);
    const list = listCoreAwareProjects([]);
    expect(list.map((e) => e.name)).toEqual(['Copied In']);
    expect(list[0]).toMatchObject({ kind: 'core', fileExists: true, uuid: 'u-in' });
    await new Promise((r) => setTimeout(r, 5));
    expect(rebuild).toHaveBeenCalledTimes(1); // once per run (mutant: rebuild on every list)
  });
});

describe('prepareLegacyOpen (D-672: every legacy open is refused)', () => {
  it('refuses a legacy project with the doc 12 message', async () => {
    h = harness([]);
    await expect(prepareLegacyOpen()).resolves.toEqual({ ok: false, errorCode: 'LEGACY_REFUSED', error: REFUSE_LEGACY_IN_CORE_ONLY });
    expect(h.engine.calls).toEqual([]);
  });

  it('D-672: with a core project open, a legacy open refuses and leaves the core project as it is', async () => {
    const [picked, real] = pkg('L.sasproject', 'u-l');
    h = harness([stop, { method: 'project.open', reply: openReply(real) }, { method: 'project.snapshot', reply: snapshotReply('u-l', 'L') }]);
    await openCoreProject({ kind: 'core', path: picked });
    const before = h.calls.length;
    await expect(prepareLegacyOpen()).resolves.toEqual({ ok: false, errorCode: 'LEGACY_REFUSED', error: REFUSE_LEGACY_IN_CORE_ONLY });
    expect(h.calls.length).toBe(before);
    expect(getCurrentCoreProject()?.uuid).toBe('u-l');
    expect(h.engine.remaining()).toBe(0);
  });
});

describe('re-read round 3 (S-A, S-B, S-D, S-G, S-H, NITs)', () => {
  it('S-A: mid-open (before the adopt) the open counts as core: resolveBoundProject-style guards see "opening"', async () => {
    const [picked, real] = pkg('A.sasproject', 'u-a');
    h = harness([stop, { method: 'project.open', reply: openReply(real) }, { method: 'project.snapshot', reply: snapshotReply('u-a', 'A') }]);
    let during: [boolean, boolean] | null = null;
    h.onCleanup(() => {
      during = [isCoreProjectOpenOrOpening(), getCurrentCoreProject() !== null];
    });
    await openCoreProject({ kind: 'core', path: picked });
    expect(during).toEqual([true, false]); // no project adopted yet, but the guard holds
    expect(isCoreProjectOpenOrOpening()).toBe(true); // now open
  });

  it('S-A: a failed open clears the opening flag', async () => {
    const [picked] = pkg('L.sasproject', 'u-l');
    h = harness([stop, { method: 'project.open', reply: fail('PROJECT_LOCKED') }]);
    await openCoreProject({ kind: 'core', path: picked });
    expect(isCoreProjectOpenOrOpening()).toBe(false);
  });

  it('S-D, as D-350 rules it: the cloud key is project.id from the snapshot; a documentId field is not read', async () => {
    const [picked, real] = pkg('D.sasproject', 'u-d');
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(real) },
      { method: 'project.snapshot', reply: snapshotReply('u-d', 'D', { project: { id: 'u-d', name: 'D', tempo: 96, documentId: 'doc-minted-1' } }) },
    ]);
    await openCoreProject({ kind: 'core', path: picked });
    expect(coreBindingState(getCurrentCoreProject()!, true).boundProject.documentId).toBe('u-d');
    expect(effectiveDocumentId({ uuid: 'u-d' })).toBe('u-d');
    expect(real).toContain('D.sasproject');
  });

  it('S-G: a quit during an open stuck in project.open: bounded, and no reopen runs after it', async () => {
    const [picked] = pkg('Q.sasproject', 'u-q');
    let finishOpen: (r: BridgeResult<unknown>) => void = () => undefined;
    h = harness([stop, { method: 'project.open', reply: () => new Promise((resolve) => { finishOpen = resolve; }) }]);
    const opening = openCoreProject({ kind: 'core', path: picked });
    await new Promise((r) => setTimeout(r, 0));
    jest.useFakeTimers();
    const quitting = closeCoreProjectForQuit();
    await jest.advanceTimersByTimeAsync(CORE_QUIT_TOTAL_BOUND_MS - CORE_QUIT_CLOSE_BOUND_MS);
    expect(await quitting).toEqual({ success: true }); // nothing adopted: nothing to close
    jest.useRealTimers();
    const before = h.calls.length;
    finishOpen(fail('PROJECT_LOCKED'));
    expect(await opening).toMatchObject({ success: false, errorCode: 'APP_QUITTING' });
    expect(h.calls.slice(before)).toEqual([]);
  });

  it('S-G: an open that SUCCEEDS after the quit began is released on the core, never adopted', async () => {
    const [picked, real] = pkg('Q.sasproject', 'u-q');
    let finishOpen: (r: BridgeResult<unknown>) => void = () => undefined;
    h = harness([
      stop,
      { method: 'project.open', reply: () => new Promise((resolve) => { finishOpen = resolve; }) },
      { method: 'project.close', reply: closeOk },
    ]);
    const opening = openCoreProject({ kind: 'core', path: picked });
    await new Promise((r) => setTimeout(r, 0));
    beginCoreQuit();
    finishOpen(openReply(real));
    expect(await opening).toMatchObject({ success: false, errorCode: 'APP_QUITTING' });
    expect(getCurrentCoreProject()).toBeNull();
    expect(h.engine.remaining()).toBe(0);
  });

  it('S-H: the transition wait is bounded: a never-finishing transition does not hold the close', async () => {
    const [picked, real] = pkg('W.sasproject', 'u-w');
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(real) },
      { method: 'project.snapshot', reply: snapshotReply('u-w', 'W') },
      { method: 'project.saveAs', reply: () => new Promise(() => undefined) },
      { method: 'project.close', reply: closeOk },
    ]);
    await openCoreProject({ kind: 'core', path: picked });
    void saveCoreProjectAs(path.join(scratch, 'Never.sasproject'));
    await new Promise((r) => setTimeout(r, 0));
    jest.useFakeTimers();
    const closing = closeCoreProject({ timeoutMs: 10_000, waitMs: 5_000 });
    await jest.advanceTimersByTimeAsync(4_999);
    expect(h.engine.calls.map((c) => c.method)).not.toContain('project.close');
    await jest.advanceTimersByTimeAsync(1);
    expect(await closing).toEqual({ success: true, acknowledged: true });
  });

  it('S-H: coreQuitDeps counts a transition in flight as core', async () => {
    const [picked] = pkg('T.sasproject', 'u-t');
    let finish: (r: BridgeResult<unknown>) => void = () => undefined;
    h = harness([stop, { method: 'project.open', reply: () => new Promise((resolve) => { finish = resolve; }) }]);
    expect(coreQuitDeps().isCoreProject()).toBe(false);
    const opening = openCoreProject({ kind: 'core', path: picked });
    await new Promise((r) => setTimeout(r, 0));
    expect(coreQuitDeps().isCoreProject()).toBe(true);
    finish(fail('PROJECT_LOCKED'));
    await opening;
    expect(coreQuitDeps().isCoreProject()).toBe(false);
  });

  it('S-H: ~/Documents with iCloud off is allowed; a torn package with only manifest.prev.json passes the check', async () => {
    const docs = path.join(scratch, 'home', 'Documents', 'D.sasproject');
    writePackage(docs, 'u-d', 'D');
    const torn = path.join(scratch, 'Torn.sasproject');
    writePackage(torn, 'u-t', 'T');
    fs.renameSync(path.join(torn, 'manifest.json'), path.join(torn, 'manifest.prev.json'));
    h = harness([]);
    expect(preflightOpenTarget(docs, path.join(scratch, 'home'))).toEqual({ ok: true });
    expect(preflightOpenTarget(torn, path.join(scratch, 'home'))).toEqual({ ok: true });
  });

  describe('a project whose files cannot be read now is not damaged and not missing', () => {
    const refuse = (name: string, code: string): void => {
      const real = jest.requireActual<typeof fs>('fs');
      for (const how of ['readFileSync', 'statSync'] as const) {
        const was = real[how] as (...a: unknown[]) => unknown;
        jest.spyOn(real, how).mockImplementation(((file: unknown, ...rest: unknown[]) => {
          if (path.basename(String(file)) === name) throw Object.assign(new Error(`${code}: ${name}`), { code });
          return was(file, ...rest);
        }) as never);
      }
    };
    const check = (): unknown => {
      writePackage(path.join(scratch, 'H.sasproject'), 'u-h', 'H');
      return preflightOpenTarget(path.join(scratch, 'H.sasproject'), path.join(scratch, 'home'));
    };
    afterEach(() => { jest.restoreAllMocks(); });

    it.each([
      ['manifest.json', 'EBUSY', 'FILE_HELD', /^Another program is using the project's file manifest\.json.*Nothing was changed\. Close the other program, .* or restart the computer\. Then try again\.$/],
      ['manifest.json', 'EIO', 'FILE_UNREADABLE', /^The project's file manifest\.json could not be read: its drive or network folder does not answer \(EIO\)\. Nothing was changed\. Try again when it answers\. If it stays like this, move that file out .* keep it: .*\.$/],
      ['manifest.json', 'EACCES', process.platform === 'win32' ? 'FILE_HELD' : 'FILE_UNREADABLE', process.platform === 'win32' ? /^Another program/ : /not allowed to read it\. Nothing was changed\. Give yourself the right to read it, then try again\.$/],
      ['H.sasproject', 'ETIMEDOUT', 'FILE_UNREADABLE', /^The project folder could not be read: .*\. Nothing was changed\. Try again when it answers\.$/],
    ])('%s answers %s: %s', (name, code, errorCode, words) => {
      writePackage(path.join(scratch, 'H.sasproject'), 'u-h', 'H');
      fs.copyFileSync(path.join(scratch, 'H.sasproject', 'manifest.json'), path.join(scratch, 'H.sasproject', 'manifest.prev.json'));
      refuse(name, code);
      expect(preflightOpenTarget(path.join(scratch, 'H.sasproject'), path.join(scratch, 'home'))).toEqual({ ok: false, errorCode, error: expect.stringMatching(words) });
    });

    it('one that is not there is still said to be missing', () => {
      expect(preflightOpenTarget(path.join(scratch, 'Gone.sasproject'), path.join(scratch, 'home'))).toMatchObject({ errorCode: 'PROJECT_NOT_FOUND' });
      expect(check()).toEqual({ ok: true });
    });
  });

  it('N3: core to core, B answers ENGINE_BUSY while the close drains: waited out once, then B opens', async () => {
    const [a, ra] = pkg('A.sasproject', 'u-a');
    const [b, rb] = pkg('B.sasproject', 'u-b');
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(ra) },
      { method: 'project.snapshot', reply: snapshotReply('u-a', 'A') },
      stop,
      { method: 'project.close', reply: closeOk },
      { method: 'project.open', params: { path: b }, reply: fail('ENGINE_BUSY', 'closing; retry') },
      { method: 'project.open', params: { path: b }, reply: openReply(rb) },
      { method: 'project.snapshot', reply: snapshotReply('u-b', 'B') },
    ]);
    await openCoreProject({ kind: 'core', path: a });
    jest.useFakeTimers();
    const opening = openCoreProject({ kind: 'core', path: b });
    await jest.advanceTimersByTimeAsync(CORE_SWITCH_DRAIN_MS);
    expect(await opening).toMatchObject({ success: true });
    expect(h.engine.remaining()).toBe(0);
  });

  it('S3 r3 N-3: an unknown document mode (a newer core) opens READ-ONLY with its reason, as the read model does', async () => {
    const [picked, real] = pkg('F.sasproject', 'u-f');
    h = harness([
      stop,
      { method: 'project.open', reply: openReply(real, { mode: 'futureMode' }) },
      { method: 'project.snapshot', reply: snapshotReply('u-f', 'F', { mode: 'futureMode', readOnly: null }) },
    ]);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await openCoreProject({ kind: 'core', path: picked })).toMatchObject({ success: true, readOnly: true });
    expect(getCurrentCoreProject()).toMatchObject({ mode: 'readOnly', readOnly: true, readOnlyWhy: "unknown document mode 'futureMode'" });
    expect(await saveCoreProject()).toMatchObject({ success: false, errorCode: 'READ_ONLY' });
    warn.mockRestore();
  });
});

describe('S-516: the open\'s N-c notices, the deck copies kept as scenes, and the set-aside edits', () => {
  it('toasts the missing file once (its setAside folded in), names a kept deck copy, and counts trash/ (read-only)', async () => {
    const { readCoreSetAside } = await import('../core-trash');
    const [picked, real] = pkg('Song.sasproject', 'u-1', 'Song');
    // One set-aside tail (counted) and one GC-trashed blob (not counted: it ages out on its own).
    fs.mkdirSync(path.join(real, 'trash'));
    fs.writeFileSync(path.join(real, 'trash', 'intents.jsonl.tail-5-9.1762500000'), 'x'.repeat(2048));
    fs.writeFileSync(path.join(real, 'trash', 'audio%2Fab.wav.1762500000'), 'y'.repeat(4096));
    const notices = [
      { kind: 'setAside', seq: 5, saved: 'trash/intents.jsonl.tail-5-9.1762500000', why: 'a file the document names is missing on disk', skipped: [5, 7] },
      { kind: 'audioSourceMissing', ref: 'audio/Kick Loop.wav', seq: 5, skipped: [{ seq: 5, why: 'names the missing file' }, { seq: 7, why: 'shares the track\'s clip list' }], saved: 'trash/intents.jsonl.tail-5-9.1762500000' },
      { kind: 'deckClonesConverted', sceneIds: ['scene-1'], why: 'an arrangement references them: kept as user scenes' },
    ];
    h = harness([
      stop,
      { method: 'project.open', params: { path: picked }, reply: openReply(real, { notices }) },
      { method: 'project.snapshot', reply: snapshotReply('u-1', 'Song') },
    ]);
    h.deps.readSetAside = readCoreSetAside;
    h.deps.sceneName = (id: string): string | null => (id === 'scene-1' ? 'perf_Verse' : null);
    const r = await openCoreProject({ kind: 'core', path: picked });
    expect(r.success).toBe(true);
    expect(h.toasts.map((t) => t.title)).toEqual(['Audio file missing', 'Deck copy kept as a scene']);
    expect(h.toasts[0].message).toBe(
      "An audio file this project uses is missing on disk (Kick Loop.wav), so 2 edits that use it were set aside. They are kept in the project's trash until you empty it. Once the file is there again, \"Bring back set-aside edits...\" in the project menu puts them back."
    );
    expect(h.toasts[1].message).toBe('"Verse (deck)" was kept as a scene because an arrangement uses it.');
    const cur = getCurrentCoreProject();
    expect(cur?.notices.find((n) => n.kind === 'deckClonesConverted')?.names).toEqual(['Verse (deck)']);
    expect(cur?.setAside).toEqual({ files: 1, bytes: 2048, canEmpty: true });
    const b = coreBindingState(cur as NonNullable<typeof cur>, true);
    expect(b.boundProject.setAside).toEqual({
      files: 1,
      bytes: 2048,
      canEmpty: true,
      text: "1 set of set-aside edits is kept in this project's trash (2 KB) until you empty it.",
    });
    // A later notice (a clone retired while an arrangement uses it) is named from the held document too.
    h.engine.emit({ name: 'projectNotice', params: { kind: 'deckClonesConverted', sceneIds: ['scene-1'], why: 'x' } });
    expect(h.toasts[h.toasts.length - 1].message).toBe('"Verse (deck)" was kept as a scene because an arrangement uses it.');
  });

  it('nothing set aside: the binding state shows none; a checkpointFailed open is read-only with its own banner', async () => {
    const { readCoreSetAside } = await import('../core-trash');
    const [picked, real] = pkg('Song.sasproject', 'u-1', 'Song');
    h = harness([
      stop,
      {
        method: 'project.open',
        params: { path: picked },
        reply: openReply(real, { mode: 'readOnly', notices: [{ kind: 'checkpointFailed', why: 'disk full' }] }),
      },
      { method: 'project.snapshot', reply: snapshotReply('u-1', 'Song', { mode: 'readOnly', readOnly: 'checkpointFailed' }) },
    ]);
    h.deps.readSetAside = readCoreSetAside;
    expect((await openCoreProject({ kind: 'core', path: picked })).readOnly).toBe(true);
    const cur = getCurrentCoreProject() as NonNullable<ReturnType<typeof getCurrentCoreProject>>;
    expect(cur.setAside).toBeNull();
    const b = coreBindingState(cur, true);
    expect(b.boundProject.setAside).toBeNull();
    expect(b.boundProject.banner?.message).toMatch(/could not be updated to set them aside: a write failed \(disk full\)\. It opened read-only/);
    expect(h.toasts.map((t) => t.title)).toEqual(['Opened read-only']);
  });
});


describe('Trial 1: a New gets its default scene (seedNewProject)', () => {
  const folder = (): string => path.join(scratch, 'Music', 'Signals and Sorcery');
  const newSteps = (target: string): Step[] => [
    stop,
    { method: 'project.new', params: { name: 'Untitled', path: target }, reply: openReply(target) },
    { method: 'project.snapshot', reply: snapshotReply('u-new', 'Untitled') },
  ];

  it('after the open is adopted (projectLoaded, switched), before newCoreProject returns', async () => {
    const target = path.join(folder(), 'Untitled.sasproject');
    h = harness(newSteps(target));
    let seededWith: string | undefined;
    h.deps.seedNewProject = async (): Promise<void> => {
      h.calls.push('seed');
      seededWith = getCurrentCoreProject()?.id;
    };
    expect(await newCoreProject()).toMatchObject({ success: true, projectId: `core:${target}` });
    expect(h.calls.slice(-3)).toEqual(['projectLoaded', `switched:core:${target}`, 'seed']);
    expect(seededWith).toBe(`core:${target}`);
  });

  it('the project is created with its first scene in it', async () => {
    const target = path.join(folder(), 'Untitled.sasproject');
    const scene = { id: 's-1', name: 'Scene 1' };
    const [first, , last] = newSteps(target);
    h = harness([first as Step, { method: 'project.new', params: { name: 'Untitled', path: target, scene }, reply: openReply(target) }, last as Step]);
    h.deps.firstScene = () => scene;
    expect(await newCoreProject()).toMatchObject({ success: true, projectId: `core:${target}` });
  });

  it('a throwing seed never fails the New', async () => {
    const target = path.join(folder(), 'Untitled.sasproject');
    h = harness(newSteps(target));
    h.deps.seedNewProject = async (): Promise<void> => {
      throw new Error('lane broken');
    };
    expect(await newCoreProject()).toMatchObject({ success: true, projectId: `core:${target}` });
  });

  it('a refused New is not seeded; an open of an existing package is never seeded', async () => {
    const target = path.join(folder(), 'Untitled.sasproject');
    h = harness([stop, { method: 'project.new', params: { name: 'Untitled', path: target }, reply: fail('PROJECT_LOCKED') }]);
    let seeds = 0;
    h.deps.seedNewProject = async (): Promise<void> => {
      seeds++;
    };
    expect((await newCoreProject()).success).toBe(false);
    h.library.close();
    _resetCoreProjectSessionForTests();
    const [picked, real] = pkg('Song.sasproject', 'u-1', 'Song');
    h = harness([stop, { method: 'project.open', params: { path: picked }, reply: openReply(real) }, { method: 'project.snapshot', reply: snapshotReply('u-1', 'Song') }]);
    h.deps.seedNewProject = async (): Promise<void> => {
      seeds++;
    };
    expect((await openCoreProject({ kind: 'core', path: picked })).success).toBe(true);
    expect(seeds).toBe(0);
  });
});

describe('Trial 1 r3: the deck session announce after an open (D-392)', () => {
  it('an interactive open announces the decks once, after projectLoaded; a throwing announce never fails the open', async () => {
    const [picked, real] = pkg('Song.sasproject', 'u-1', 'Song');
    h = harness([stop, { method: 'project.open', params: { path: picked }, reply: openReply(real) }, { method: 'project.snapshot', reply: snapshotReply('u-1', 'Song') }]);
    h.deps.announceDeckSession = (): void => {
      h.calls.push('announceDecks');
      throw new Error('no window');
    };
    expect((await openCoreProject({ kind: 'core', path: picked })).success).toBe(true);
    const i = h.calls.indexOf('projectLoaded');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(h.calls[i + 1]).toBe('announceDecks');
  });
});

describe('#606: the unsaved-changes dot after an explicit Save / Save As (D-872)', () => {
  const edit = (): void => handleDomainEvent({ type: 'track:mute-changed', payload: {} as never });
  const opened = (real: string): Step[] => [
    stop,
    { method: 'project.open', reply: openReply(real) },
    { method: 'project.snapshot', reply: snapshotReply('u-d', 'D') },
  ];

  beforeEach(() => __resetDocumentDirtyForTesting());
  afterEach(() => __resetDocumentDirtyForTesting());

  it('(a)(b) a successful Save clears the dot (also "nothing to save"), and a later edit lights it again', async () => {
    const [picked, real] = pkg('D.sasproject', 'u-d', 'D');
    h = harness([
      ...opened(real),
      { method: 'project.save', events: [committedEv], reply: saveOk },
      { method: 'project.save', reply: ok({ success: false, errorCode: 'SAVE_NOTHING_TO_SAVE' }) },
    ]);
    await openCoreProject({ kind: 'core', path: picked });
    edit();
    expect(isDocumentDirty()).toBe(true);
    expect(await saveCoreProject()).toMatchObject({ success: true, nothingToSave: false });
    expect(isDocumentDirty()).toBe(false);
    edit();
    expect(isDocumentDirty()).toBe(true);
    expect(await saveCoreProject()).toMatchObject({ success: true, nothingToSave: true });
    expect(isDocumentDirty()).toBe(false);
  });

  it('(c) a failed or refused Save leaves the dot lit', async () => {
    const [picked, real] = pkg('D.sasproject', 'u-d', 'D');
    h = harness([
      ...opened(real),
      { method: 'project.save', reply: ok({ success: false, errorCode: 'SAVE_WRITE_FAILED', why: 'a write failed: EROFS' }) },
      { method: 'project.save', reply: ok({ success: false, errorCode: 'SAVE_WRITE_FAILED', why: 'commit refused', refused: true, code: 'BLOB_MISSING' }) },
    ]);
    await openCoreProject({ kind: 'core', path: picked });
    edit();
    expect(await saveCoreProject()).toMatchObject({ success: false, errorCode: 'SAVE_WRITE_FAILED' });
    expect(isDocumentDirty()).toBe(true);
    expect(await saveCoreProject()).toMatchObject({ success: false, refused: true });
    expect(isDocumentDirty()).toBe(true);
  });

  it('does not clear the unsaved mark after a successful but superseded Save reply', async () => {
    const [picked, real] = pkg('D.sasproject', 'u-d', 'D');
    let current = true;
    h = harness([...opened(real), { method: 'project.save', reply: () => {
      current = false;
      return Promise.resolve(saveOk);
    } }]);
    await openCoreProject({ kind: 'core', path: picked });
    edit();
    const guard = () => { if (!current) throw new CoreOperationCancelledError('changed'); };
    await expect(runInCoreOperationGuard(guard, saveCoreProject)).rejects.toThrow(CoreOperationCancelledError);
    expect(isDocumentDirty()).toBe(true);
  });

  it('(c) an edit that lands while the Save runs keeps the dot lit (the commit may not hold it)', async () => {
    const [picked, real] = pkg('D.sasproject', 'u-d', 'D');
    h = harness([
      ...opened(real),
      {
        method: 'project.save',
        reply: () => {
          edit();
          return Promise.resolve(saveOk);
        },
      },
      { method: 'project.save', reply: saveOk },
    ]);
    await openCoreProject({ kind: 'core', path: picked });
    edit();
    expect(await saveCoreProject()).toMatchObject({ success: true });
    expect(isDocumentDirty()).toBe(true);
    // The next Save holds it: clean.
    expect(await saveCoreProject()).toMatchObject({ success: true });
    expect(isDocumentDirty()).toBe(false);
  });

  it.each(['during copy', 'during snapshot', 'after adoption', 'after switch', 'same path reopened', 'unchanged'])(
    'Save As fences delayed switch events and preserves pending edits: %s', async when => {
      const [picked, real] = pkg('D.sasproject', 'u-d', 'D');
      const dst = path.join(scratch, 'Copy.sasproject');
      h = harness([
        ...opened(real),
        {
          method: 'project.saveAs',
          reply: async () => {
            writePackage(dst, 'u-copy', 'D');
            if (when === 'during copy') edit();
            return ok({ success: true, path: dst, projectId: 'u-copy', committed: { generation: 1, lastSeq: 4 }, fallback: false });
          },
        },
        {
          method: 'project.snapshot',
          reply: async () => {
            if (when === 'during snapshot') edit();
            if (when === 'same path reopened') setCurrentCoreProject({ ...getCurrentCoreProject()! });
            return snapshotReply('u-copy', 'D');
          },
        },
      ]);
      await openCoreProject({ kind: 'core', path: picked });
      handleDomainEvent({ type: 'project:switched', payload: { projectId: 'core:' + real } });
      edit();
      const delayed: Array<() => void> = [];
      h.deps.emitSwitched = (id: string, dirtyStateHandled?: true) => {
        delayed.push(() => handleDomainEvent({ type: 'project:switched', payload: { projectId: id, dirtyStateHandled } }));
      };
      const result = await saveCoreProjectAs(dst);
      if (when === 'same path reopened') {
        expect(result).toMatchObject({ success: false, errorCode: 'PROJECT_CHANGED', filePath: dst });
        expect(getCurrentCoreProject()?.path).toBe(real);
        expect(delayed).toHaveLength(0);
        expect(isDocumentDirty()).toBe(true);
        return;
      }
      expect(result.success).toBe(true);
      expect(delayed).toHaveLength(1);
      if (when === 'after switch') handleDomainEvent({ type: 'project:switched', payload: { projectId: 'core:another' } });
      if (when === 'after adoption' || when === 'after switch') edit();
      delayed[0]();
      expect(getDocumentDirtyState()).toEqual({
        projectId: when === 'after switch' ? 'core:another' : result.projectId,
        dirty: when !== 'unchanged',
      });
    }
  );

  it.each(['saved', 'unsaved', 'failed'])('accounts for the outgoing owner at close (%s)', async (mode) => {
    const [picked, real] = pkg('Close.sasproject', 'u-d', 'D');
    const reply = mode === 'failed' ? fail('ENGINE_BUSY') : ok({ success: true, saved: mode === 'saved' });
    h = harness([...opened(real), { method: 'project.close', reply }]);
    await openCoreProject({ kind: 'core', path: picked });
    const projectId = getCurrentCoreProject()!.id;
    handleDomainEvent({ type: 'project:switched', payload: { projectId } });
    edit();
    const result = await closeCoreProject();
    expect(result.success).toBe(mode !== 'failed');
    if (mode === 'unsaved') expect(result.saved).toBe(false);
    expect(getDocumentDirtyState()).toEqual(mode === 'failed'
      ? { projectId, dirty: true }
      : { projectId: null, dirty: false });
  });

  it.each(['closed', 'reopened', 'updated'])('checks the binding after lazy switch imports (%s)', async (mode) => {
    const { DomainEventBus } = await import('../domain-event-bus');
    const [picked, real] = pkg('Delayed.sasproject', 'u-d', 'D');
    h = harness([...opened(real)]);
    await openCoreProject({ kind: 'core', path: picked });
    const first = getCurrentCoreProject()!;
    const events: unknown[] = [];
    const off = DomainEventBus.getInstance().subscribe('project:switched', (event) => { events.push(event.payload); });
    try {
      const pending = emitCoreSwitch(first.id, true);
      if (mode === 'closed') setCurrentCoreProject(null);
      if (mode === 'reopened') setCurrentCoreProject({ ...first });
      if (mode === 'updated') updateCurrentCoreProject({ name: 'Renamed' });
      await pending;
      expect(events).toEqual(mode === 'updated' ? [{ projectId: first.id, dirtyStateHandled: true }] : []);
    } finally {
      off();
    }
  });

  it('(a)(c) Save As: the copy starts clean (project:switched); a failed Save As leaves the dot lit', async () => {
    const [picked, real] = pkg('D.sasproject', 'u-d', 'D');
    const dst = path.join(scratch, 'Copy.sasproject');
    h = harness([
      ...opened(real),
      { method: 'project.saveAs', params: { path: path.join(scratch, 'Taken.sasproject') }, reply: fail('SAVE_AS_EXISTS') },
      {
        method: 'project.saveAs',
        params: { path: dst },
        events: [committedEv],
        reply: () => {
          writePackage(dst, 'u-copy', 'D');
          return Promise.resolve(ok({ success: true, path: dst, projectId: 'u-copy', committed: { generation: 1, lastSeq: 4 }, fallback: false }));
        },
      },
      { method: 'project.snapshot', reply: snapshotReply('u-copy', 'D') },
    ]);
    // The real emitSwitched puts project:switched on the bus; the dirty service resets on it.
    h.deps.emitSwitched = (id) => handleDomainEvent({ type: 'project:switched', payload: { projectId: id } as never });
    await openCoreProject({ kind: 'core', path: picked });
    edit();
    expect(await saveCoreProjectAs(path.join(scratch, 'Taken.sasproject'))).toMatchObject({ success: false });
    expect(isDocumentDirty()).toBe(true);
    expect(await saveCoreProjectAs(dst)).toMatchObject({ success: true });
    expect(isDocumentDirty()).toBe(false);
    edit();
    expect(isDocumentDirty()).toBe(true);
  });
});
