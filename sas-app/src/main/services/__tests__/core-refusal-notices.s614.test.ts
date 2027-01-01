/**
 * @jest-environment node
 *
 * S-614: the app half of S-588 (ADR 0002 A10, ADR 0006 amendment S-574: a commit REFUSED vs FAILED), S-574b item 2
 * (refused open-time commits stay read-only, never Save As as the way out), S-621 (#26:
 * `checkpointDeferred {landed: false | true}`), S-610 (`MODEL_LIMIT_EXCEEDED {kind: "streamsPerScene"}`) and D-499
 * (every banner state readable headless: project_get_status and the save reply carry the same words).
 *
 * Fake core notices and replies in the core's shapes (sas-engine-core l2-package `control.rs` close_reply,
 * save_failed_reply, snapshot `refused`, `commitRefused` / `{ended: true}`). No engine, no DB; the package is a temp
 * folder.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
jest.mock('../plugin-scan-cache', () => ({ pluginScanCache: {} }));
jest.mock('../core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import type { BridgeResult } from '../../../audio-engine/bridge-interface';
import { LibraryIndex } from '../../library/library-index';
import { makeCoreProjectClient, parseCloseReply, parseExportReply, parseSaveAsReply, parseSaveReply, parseSnapshotHead, type CoreProjectClient, type CoreProjectEngine } from '../core-project-client';
import {
  _resetCoreProjectSessionForTests,
  closeCoreProject,
  closeCoreProjectForQuit,
  coreBindingState,
  exportCoreProject,
  coreSaveAsRefusal,
  lastCoreProjectClose,
  openCoreProject,
  saveCoreProject,
  setCoreProjectSessionDeps,
  type CoreProjectSessionDeps,
  type CoreSessionToast,
} from '../core-project-session';
import { getCurrentCoreProject } from '../core-project-state';
import { closeUnsavedMessage, noticeBanner, saveRefusedMessage, stickyBanner, COMMIT_CLEARED_NOTICE_KINDS, READ_ONLY_NOTICE_KINDS } from '../core-project-notices';
import { coreWriteFailure, streamsPerSceneMessage } from '../core-intents';
import { coreFailureResult } from '../../tools/lib/core-tool-result';
import { CORE_API_GAP_TOOL_HANDLERS } from '../../tools/core/core-api-gap-handlers';
import { CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tools/tool-core-classification';

const ok = (data: unknown): BridgeResult<unknown> => ({ ok: true, data });

// ---------------------------------------------------------------------------------------------------------------
// The words (pure)
// ---------------------------------------------------------------------------------------------------------------

describe('commitRefused: a refusal, not a read-only state', () => {
  const n = { kind: 'commitRefused', op: 'commit', code: 'BLOB_MISSING', path: 'audio/ab/abcdef.wav', why: 'blob missing', generation: 3, unsaved: [{ seq: 5, command: 'x' }], unsavedCount: 7 };

  it('is a sticky warning on a WRITABLE project, worded by code, with copyable details', () => {
    const b = noticeBanner(n);
    expect(b).toMatchObject({ severity: 'warning', title: "Changes aren't being saved", sticky: true });
    expect(b?.message).toBe(
      'The last 7 edits could not be saved: a file the project uses is missing ("abcdef.wav"). Nothing is lost and you can keep working: every edit is kept and replays the next time the project opens, once the file is back; otherwise they are set aside and kept in the trash. Put the file back where it was, or undo or remove what uses it; saving starts again by itself.'
    );
    expect(b?.message).not.toMatch(/read-only|Save As/);
    expect(b?.details).toBe('code: BLOB_MISSING\npath: audio/ab/abcdef.wav\nwhy: blob missing');
    expect(stickyBanner('readWrite', null, [n])?.title).toBe("Changes aren't being saved");
    expect(READ_ONLY_NOTICE_KINDS.has('commitRefused')).toBe(false);
    expect(COMMIT_CLEARED_NOTICE_KINDS.has('commitRefused')).toBe(true);
  });

  it('BLOB_CORRUPT names possible storage damage; an unknown code names itself', () => {
    expect(noticeBanner({ ...n, code: 'BLOB_CORRUPT' })?.message).toMatch(/is damaged \("abcdef\.wav"\): its contents don't match what was saved, or the storage may be damaged\. .*Import the original file again/);
    expect(noticeBanner({ ...n, code: 'SOMETHING_NEW', path: '' })?.message).toMatch(/could not be saved: the project refused the save \(SOMETHING_NEW\)\..*replays the next time the project opens, once the cause is fixed; otherwise they are set aside and kept in the trash\./);
  });

  it('{ended: true} names the closed project (the app adds projectName)', () => {
    const b = noticeBanner({ ...n, ended: true, projectName: 'Second Rain', unsavedCount: 1 });
    expect(b).toMatchObject({ title: 'Closed without saving', sticky: false });
    expect(b?.message).toBe(
      '"Second Rain" closed with 1 edit that could not be saved: a file the project uses is missing ("abcdef.wav"). Nothing is lost: it is kept and replays the next time you open it, once the file is back; otherwise it is set aside and kept in the trash. When you do: put the file back where it was, or undo or remove what uses it.'
    );
  });
});

describe('refused open-time commits: read-only, never Save As as the way out (#21)', () => {
  it('checkpointFailed refused names the missing file; BLOB_CORRUPT its wording; without refused, the write-failure words', () => {
    const refused = noticeBanner({ kind: 'checkpointFailed', refused: true, code: 'BLOB_MISSING', path: 'audio/kick.wav', why: 'x' });
    expect(refused).toMatchObject({ severity: 'error', title: 'Opened read-only', sticky: true });
    expect(refused?.message).toBe(
      'Some edits could not be restored, and the project could not be updated to set them aside: a file the project uses is missing ("kick.wav"). It opened read-only so nothing is lost; Save As can\'t get around this, because the copy would be refused for the same reason. Put the missing file back where it was, then reopen the project.'
    );
    expect(refused?.message).not.toMatch(/Save As writes|Use Save As/);
    expect(noticeBanner({ kind: 'checkpointFailed', refused: true, code: 'BLOB_CORRUPT', path: 'audio/kick.wav' })?.message).toMatch(/is damaged \("kick\.wav"\).*or the storage may be damaged.*Replace the damaged file with a good copy, then reopen/);
    expect(noticeBanner({ kind: 'checkpointFailed', why: 'disk full' })?.message).toMatch(/: a write failed \(disk full\)\. It opened read-only so nothing is lost: fix the cause \(for example free up disk space\), then reopen the project\.$/);
  });

  it('upgradeCommitFailed refused has Copy details and no Save As; failed keeps Save As (C-8a)', () => {
    const refused = noticeBanner({ kind: 'upgradeCommitFailed', refused: true, code: 'STALE_STATE_NOT_BLOB', path: '' });
    expect(refused?.message).toMatch(/^This project could not be upgraded to the current format: a plugin's saved state points at something that isn't a saved file\. It opened read-only.*Save As can't get around this.*Fix what the details name \(Copy details\), then reopen the project\.$/);
    expect(refused?.details).toBe('code: STALE_STATE_NOT_BLOB');
    expect(noticeBanner({ kind: 'upgradeCommitFailed', why: 'EIO' })?.message).toMatch(/a write failed \(EIO\).*Save As writes an upgraded copy\.$/);
  });

  it('reidentifyFailed refused is worded by code; without refused the identity words stay', () => {
    expect(noticeBanner({ kind: 'reidentifyFailed', refused: true, code: 'STALE_STATE_NOT_BLOB', path: '' })?.message).toMatch(/^This copy could not be given its own identity: a plugin's saved state.*opened read-only/);
    expect(noticeBanner({ kind: 'reidentifyFailed', why: 'x', errno: 5 })?.message).toBe('This copy could not be given its own identity, so it opened read-only.');
  });

  it('an unknown notice kind is still ignored safely', () => {
    expect(noticeBanner({ kind: 'someFutureKind', refused: true, code: 'X' })).toBeNull();
  });
});

describe('checkpointDeferred (S-621, #26)', () => {
  const base = { kind: 'checkpointDeferred', refused: true, code: 'BLOB_MISSING', path: 'audio/kick.wav', why: 'w', saved: 'trash/intents.jsonl.tail-4-9.1' };

  it('landed:false: set aside, the next change makes it permanent, restore now and reopen, the trash path', () => {
    const b = noticeBanner({ ...base, landed: false });
    expect(b).toMatchObject({ severity: 'warning', title: 'Some edits set aside', sticky: true });
    expect(b?.message).toBe(
      'Some edits could not be restored on open (a file the project uses is missing ("kick.wav")) and are set aside. You can keep working, but the next change makes the skips permanent; the originals are kept in trash/intents.jsonl.tail-4-9.1. To get them back instead, restore the missing file now and reopen the project before you change anything.'
    );
    expect(stickyBanner('readWrite', null, [{ ...base, landed: false }])?.title).toBe('Some edits set aside');
  });

  it('landed:true: now final', () => {
    const b = noticeBanner({ ...base, landed: true });
    expect(b).toMatchObject({ severity: 'info', title: 'Set-aside edits are now final', sticky: false });
    expect(b?.message).toMatch(/^The edits set aside when this project opened are now final: the originals are kept in trash\/intents\.jsonl\.tail-4-9\.1 until you empty the trash/);
  });
});

describe('the wire: save / close / snapshot replies', () => {
  it('project.save refused: SAVE_WRITE_FAILED kept, refused + code in the details', () => {
    const r = parseSaveReply(ok({ success: false, errorCode: 'SAVE_WRITE_FAILED', why: 'commit refused: BLOB_MISSING', refused: true, code: 'BLOB_MISSING' }));
    expect(r).toMatchObject({ ok: false, errorCode: 'SAVE_WRITE_FAILED', details: { refused: true, code: 'BLOB_MISSING' } });
    expect(parseSaveReply(ok({ success: false, errorCode: 'SAVE_WRITE_FAILED', why: 'EIO' }))).toEqual({ ok: false, errorCode: 'SAVE_WRITE_FAILED', error: 'project.save failed: SAVE_WRITE_FAILED: EIO' });
  });

  it('project.close saved:false refused / failed, and a clean close', () => {
    expect(parseCloseReply(ok({ success: true, saved: false, refused: { code: 'BLOB_MISSING', path: 'audio/a.wav', why: 'w', generation: 3 }, unsavedCount: 4 }))).toEqual({
      ok: true,
      data: { saved: false, refused: true, code: 'BLOB_MISSING', path: 'audio/a.wav', unsavedCount: 4, failed: null },
    });
    expect(parseCloseReply(ok({ success: true, saved: false, failed: 'EIO', unsavedCount: 2 }))).toMatchObject({ ok: true, data: { saved: false, refused: false, failed: 'EIO', unsavedCount: 2 } });
    expect(parseCloseReply(ok({ success: true }))).toMatchObject({ ok: true, data: { saved: null } });
  });

  it('project.snapshot carries refused only while refused', () => {
    const head = (extra: Record<string, unknown>): ReturnType<typeof parseSnapshotHead> =>
      parseSnapshotHead(ok({ seq: 1, committed: { generation: 1, lastSeq: 1 }, mode: 'readWrite', readOnly: null, project: { id: 'u', name: 'S' }, ...extra }));
    expect(head({ refused: { code: 'BLOB_MISSING', path: 'audio/a.wav', why: 'w', generation: 3 } })).toMatchObject({ ok: true, data: { refused: { code: 'BLOB_MISSING', path: 'audio/a.wav', why: 'w', generation: 3 } } });
    const none = head({});
    expect(none.ok && 'refused' in none.data).toBe(false);
  });

  it('a close that did not save is never worded as clean', () => {
    expect(closeUnsavedMessage('Song', { saved: true, refused: false, code: null, unsavedCount: null, failed: null })).toBeNull();
    expect(closeUnsavedMessage('Song', { saved: false, refused: true, code: 'BLOB_MISSING', unsavedCount: 3, failed: null })).toBe(
      '"Song" closed with 3 edits that could not be saved: a file the project uses is missing. Nothing is lost: they are kept and replay the next time you open it, once the file is back; otherwise they are set aside and kept in the trash.'
    );
    expect(closeUnsavedMessage('Song', { saved: false, refused: false, code: null, unsavedCount: 2, failed: 'append E:\\Song\\intents.jsonl: Das Gerät ist voll. (os error 112)' })).toBe(
      '"Song" closed, but 2 edits could not be written, because the disk is full. What was written before is there when you open it again.'
    );
  });
});

describe('S-610: streamsPerScene (MODEL_LIMIT_EXCEEDED)', () => {
  const details = { kind: 'streamsPerScene', limit: 128, count: 130 };
  it('the write failure and the agent envelope carry the same words', () => {
    const f = coreWriteFailure({ ok: false, errorCode: 'MODEL_LIMIT_EXCEEDED', error: 'too many streams', details });
    expect(f).toMatchObject({ ok: false, errorCode: 'MODEL_LIMIT_EXCEEDED', retryable: false });
    const words = streamsPerSceneMessage(details);
    expect(words).toBe(
      'Nothing was changed: a scene can stream at most 128 channels of long audio clips at once (this change needs 130). Remove or shorten a long audio clip in this scene, use mono files, or put some of the clips in another scene.'
    );
    if (f.ok) throw new Error('expected a failure');
    expect(f.error).toBe(words);
    const env = coreFailureResult('sample_track_add', f);
    expect(env.error).toBe('streams_per_scene_exceeded');
    expect(JSON.stringify(env)).toContain(words);
    // another MODEL_LIMIT_EXCEEDED kind keeps its generic words
    const meta = coreWriteFailure({ ok: false, errorCode: 'MODEL_LIMIT_EXCEEDED', error: 'meta too large', details: { kind: 'meta' } });
    expect(meta.ok === false && meta.error).toBe('meta too large');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The session (fake core over the real client) + headless (D-499)
// ---------------------------------------------------------------------------------------------------------------

interface Step {
  method: string;
  reply: BridgeResult<unknown>;
  events?: Array<{ name: string; params: Record<string, unknown> }>;
}

class TranscriptEngine implements CoreProjectEngine {
  emit: (name: string, params: Record<string, unknown>) => void = () => undefined;
  constructor(private readonly steps: Step[]) {}
  push(...s: Step[]): void {
    this.steps.push(...s);
  }
  private async answer(method: string): Promise<BridgeResult<unknown>> {
    const next = this.steps.shift();
    if (!next) throw new Error(`unexpected call ${method}`);
    if (next.method !== method) throw new Error(`expected ${next.method}, got ${method}`);
    for (const e of next.events ?? []) this.emit(e.name, e.params);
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
  coreProjectExport(): Promise<BridgeResult<unknown>> {
    return this.answer('project.export');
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

let scratch: string;
const libraries: LibraryIndex[] = [];
let pkg: string;
let engine: TranscriptEngine;
let toasts: CoreSessionToast[];
let linkListeners: Array<() => void>;

function writePackage(dir: string, id: string, name: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const project = Buffer.from(JSON.stringify({ id, name, tempo: 96 }));
  fs.writeFileSync(path.join(dir, 'project.json'), project);
  const manifest = {
    schema: 'sas-project/1',
    formatVersion: 6,
    generation: 3,
    savedAt: '2026-11-14T10:00:00Z',
    appVersion: '',
    coreVersion: 'test',
    files: { 'project.json': { sha256: createHash('sha256').update(project).digest('hex'), size: project.length } },
    logs: {},
    audio: {},
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
}

const openReply = (p: string, extra: Record<string, unknown> = {}): BridgeResult<unknown> =>
  ok({ success: true, path: p, seq: 4, committed: { generation: 3, lastSeq: 4 }, replayed: 0, mode: 'readWrite', stale: {}, notices: [], ...extra });
const snapshotReply = (extra: Record<string, unknown> = {}): BridgeResult<unknown> =>
  ok({ seq: 4, committed: { generation: 3, lastSeq: 4 }, mode: 'readWrite', readOnly: null, undo: { depth: 0, redoDepth: 0 }, session: {}, stale: {}, schedule: null, project: { id: 'uuid-1', name: 'Second Rain', tempo: 96 }, ...extra });
const REFUSED = { code: 'BLOB_MISSING', path: 'audio/ab/kick.wav', why: 'blob missing', generation: 3 };

function install(steps: Step[]): void {
  engine = new TranscriptEngine(steps);
  toasts = [];
  linkListeners = [];
  const listeners: Array<(e: { eventName: string; params: Record<string, unknown> }) => void> = [];
  engine.emit = (name, params): void => listeners.forEach((l) => l({ eventName: name, params }));
  const base = makeCoreProjectClient(
    () => Promise.resolve(engine),
    (l) => {
      listeners.push(l);
      return () => undefined;
    }
  );
  const client: CoreProjectClient = {
    ...base,
    onLinkRestored: (l: () => void): (() => void) => {
      linkListeners.push(l);
      return () => {
        linkListeners = linkListeners.filter((x) => x !== l);
      };
    },
  };
  const library = new LibraryIndex(path.join(scratch, 'library.db'));
  libraries.push(library);
  const deps: CoreProjectSessionDeps = {
    client,
    library: () => library,
    cleanupForSwitch: () => Promise.resolve(),
    applyBinding: () => undefined,
    emitSwitched: () => undefined,
    emitProjectLoaded: () => undefined,
    toast: (t) => toasts.push(t),
    defaultProjectsFolder: () => path.join(scratch, 'Music'),
    homeDir: () => path.join(scratch, 'home'),
    now: () => new Date(Date.parse('2026-11-14T12:00:00Z')),
    log: () => undefined,
    warn: () => undefined,
  };
  setCoreProjectSessionDeps(deps);
}

async function openWith(openExtra: Record<string, unknown> = {}, snapExtra: Record<string, unknown> = {}): Promise<void> {
  engine.push({ method: 'transport.stop', reply: ok({ success: true }) }, { method: 'project.open', reply: openReply(pkg, openExtra) }, { method: 'project.snapshot', reply: snapshotReply(snapExtra) });
  const r = await openCoreProject({ kind: 'core', path: pkg });
  expect(r.success).toBe(true);
}

async function status(): Promise<Record<string, unknown>> {
  const r = await CORE_API_GAP_TOOL_HANDLERS.project_get_status({});
  expect(r.success).toBe(true);
  return r.changes as Record<string, unknown>;
}

function bannerTitle(): string | null {
  const cur = getCurrentCoreProject();
  return cur ? (coreBindingState(cur, true).boundProject.banner?.title ?? null) : null;
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 's614-')));
  pkg = path.join(scratch, 'Second Rain.sasproject');
  writePackage(pkg, 'uuid-1', 'Second Rain');
  _resetCoreProjectSessionForTests();
  install([]);
});

afterEach(() => {
  _resetCoreProjectSessionForTests();
  for (const l of libraries.splice(0)) l.close(); // Windows does not delete an open file
  fs.rmSync(scratch, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('the session: commitRefused lifecycle', () => {
  it('the banner shows on a writable project, is readable headless, and clears at the next projectCommitted', async () => {
    await openWith();
    engine.emit('projectNotice', { kind: 'commitRefused', op: 'commit', ...REFUSED, unsaved: [], unsavedCount: 2 });
    expect(getCurrentCoreProject()?.readOnly).toBe(false);
    expect(bannerTitle()).toBe("Changes aren't being saved");
    expect(toasts.map((t) => t.title)).toEqual(["Changes aren't being saved"]);
    // D-499: the same words headless
    const s = await status();
    expect(s).toMatchObject({ bound: true, kind: 'core', readOnly: false, mode: 'readWrite', banner: { title: "Changes aren't being saved" }, refused: { code: 'BLOB_MISSING', unsavedCount: 2 } });
    expect((s.refused as { banner: { message: string } }).banner.message).toBe(toasts[0].message);
    expect((s.notices as Array<{ kind: string; banner: { message: string } | null }>).find((n) => n.kind === 'commitRefused')?.banner?.message).toBe(toasts[0].message);
    engine.emit('projectCommitted', { generation: 4, lastSeq: 9 });
    expect(bannerTitle()).toBeNull();
    expect(getCurrentCoreProject()?.notices.some((n) => n.kind === 'commitRefused')).toBe(false);
    expect((await status()).refused).toBeNull();
    // one key: the page shows it in the place of the refusal
    const told = toasts.map((t) => [(t as { key?: string }).key, t.title]);
    expect(told).toEqual([['project-write', "Changes aren't being saved"], ['project-write', 'Saved now']]);
    engine.emit('projectCommitted', { generation: 5, lastSeq: 10 });
    expect(toasts).toHaveLength(2);
  });

  it('project.save refused: the refusal words (not SAVE_WRITE_FAILED\'s), the same in the agent tool reply', async () => {
    await openWith();
    const refusedReply = ok({ success: false, errorCode: 'SAVE_WRITE_FAILED', why: 'commit refused', refused: true, code: 'BLOB_MISSING' });
    engine.push({ method: 'project.save', reply: refusedReply });
    const r = await saveCoreProject();
    expect(r).toMatchObject({ success: false, errorCode: 'SAVE_WRITE_FAILED', refused: true, code: 'BLOB_MISSING' });
    expect(r.error).toBe(saveRefusedMessage('BLOB_MISSING', 'commit refused'));
    expect(r.error).not.toMatch(/project\.save failed|read-only/);
    engine.push({ method: 'project.save', reply: refusedReply });
    const tool = await CORE_API_GAP_TOOL_HANDLERS.project_save({});
    expect(tool).toMatchObject({ success: false, error: 'SAVE_WRITE_FAILED', message: r.error, changes: { refused: true, code: 'BLOB_MISSING' } });
    expect(getCurrentCoreProject()?.readOnly).toBe(false);
  });

  it('snapshot.refused at the open restores the banner; a reconnect restores it again and clears it when gone', async () => {
    await openWith({}, { refused: REFUSED });
    expect(bannerTitle()).toBe("Changes aren't being saved");
    expect((await status()).refused).toMatchObject({ code: 'BLOB_MISSING' });
    // a commit lands, then the link drops and comes back while the core refuses again
    engine.emit('projectCommitted', { generation: 4, lastSeq: 9 });
    expect(bannerTitle()).toBeNull();
    // (the core refuses again after that commit: its refusal names generation 4, the newest seen)
    engine.push({ method: 'project.snapshot', reply: snapshotReply({ committed: { generation: 4, lastSeq: 9 }, refused: { ...REFUSED, generation: 4 } }) });
    linkListeners.forEach((l) => l());
    await new Promise((resolve) => setImmediate(resolve));
    expect(bannerTitle()).toBe("Changes aren't being saved");
    expect(getCurrentCoreProject()?.notices.filter((n) => n.kind === 'commitRefused')).toHaveLength(1);
    // the refusal ended while the link was down
    engine.push({ method: 'project.snapshot', reply: snapshotReply({ committed: { generation: 5, lastSeq: 10 } }) });
    linkListeners.forEach((l) => l());
    await new Promise((resolve) => setImmediate(resolve));
    expect(bannerTitle()).toBeNull();
  });

  it('red team: a snapshot answered after a projectCommitted it predates never brings the banner back', async () => {
    await openWith();
    engine.emit('projectNotice', { kind: 'commitRefused', op: 'commit', ...REFUSED, unsaved: [], unsavedCount: 1 });
    expect(bannerTitle()).toBe("Changes aren't being saved");
    // the link drops and comes back: the snapshot is requested; a commit lands (event stream) before its reply
    engine.push({
      method: 'project.snapshot',
      events: [{ name: 'projectCommitted', params: { generation: 4, lastSeq: 9 } }],
      reply: snapshotReply({ refused: REFUSED }), // committed.generation 3, refused.generation 3: from before the commit
    });
    linkListeners.forEach((l) => l());
    await new Promise((resolve) => setImmediate(resolve));
    expect(bannerTitle()).toBeNull();
    expect(getCurrentCoreProject()?.notices.some((n) => n.kind === 'commitRefused')).toBe(false);
    // a current refusal (its last good generation = the newest seen) is still restored
    engine.push({ method: 'project.snapshot', reply: snapshotReply({ committed: { generation: 4, lastSeq: 9 }, refused: { ...REFUSED, generation: 4 } }) });
    linkListeners.forEach((l) => l());
    await new Promise((resolve) => setImmediate(resolve));
    expect(bannerTitle()).toBe("Changes aren't being saved");
  });

  it('checkpointDeferred at the open does not add a second banner from snapshot.refused; landed:true replaces it', async () => {
    const deferred = { kind: 'checkpointDeferred', refused: true, code: 'BLOB_MISSING', path: 'audio/ab/kick.wav', why: 'w', saved: 'trash/t.1', landed: false };
    await openWith({ notices: [deferred] }, { refused: { code: 'BLOB_MISSING', path: 'audio/ab/kick.wav', why: 'w', generation: 3 } });
    expect(getCurrentCoreProject()?.readOnly).toBe(false);
    expect(getCurrentCoreProject()?.notices.map((n) => n.kind)).toEqual(['checkpointDeferred']);
    expect(bannerTitle()).toBe('Some edits set aside');
    expect((await status()).banner).toMatchObject({ title: 'Some edits set aside' });
    engine.emit('projectNotice', { ...deferred, landed: true });
    expect(getCurrentCoreProject()?.notices.map((n) => [n.kind, n.landed])).toEqual([['checkpointDeferred', true]]);
    expect(bannerTitle()).toBeNull();
    expect(toasts.map((t) => t.title)).toContain('Set-aside edits are now final');
    expect(((await status()).notices as Array<{ banner: { title: string } | null }>)[0].banner?.title).toBe('Set-aside edits are now final');
  });

  it('a refused upgrade commit offers no Save As; the headless status says so too', async () => {
    await openWith({ mode: 'readOnly', notices: [{ kind: 'upgradeCommitFailed', refused: true, code: 'STALE_STATE_NOT_BLOB', path: '' }] }, { mode: 'readOnly', readOnly: 'upgradeCommitFailed' });
    expect(coreSaveAsRefusal()).toMatchObject({ errorCode: 'READ_ONLY' });
    const s = await status();
    expect(s).toMatchObject({ readOnly: true, saveAsAllowed: false, banner: { title: 'Opened read-only' } });
    expect((s.banner as { message: string }).message).toMatch(/Save As can't get around this/);
  });

  it('a failed (not refused) upgrade commit still offers Save As', async () => {
    await openWith({ mode: 'readOnly', notices: [{ kind: 'upgradeCommitFailed', why: 'EIO' }] }, { mode: 'readOnly', readOnly: 'upgradeCommitFailed' });
    expect(coreSaveAsRefusal()).toBeNull();
    expect((await status()).saveAsAllowed).toBe(true);
  });
});

describe('the session: close / quit with saved:false', () => {
  it('keeps a prior unsaved result distinct from a lost close reply after reopening the same package', async () => {
    await openWith();
    engine.push({ method: 'project.close', reply: ok({ success: true, saved: false, failed: 'EIO' }) });
    await closeCoreProject();
    const first = await status();
    expect(first.latestCloseAttempt).toMatchObject({ state: 'unsaved', attempt: 1, ownerGeneration: 1 });
    await openWith();
    expect((await status()).latestCloseAttempt).toEqual(first.latestCloseAttempt);
    engine.push({ method: 'project.close', reply: { ok: false, errorCode: 'RPC_TIMEOUT', error: 'offline' } });
    expect((await closeCoreProject()).success).toBe(false);
    const second = await status();
    expect(second).toMatchObject({ bound: false, lastClose: first.lastClose,
      latestCloseAttempt: { state: 'unknown', attempt: 2, ownerGeneration: 2 } });
    expect(JSON.stringify(second.latestCloseAttempt)).not.toContain(scratch);
    expect(await status()).toEqual(second);
  });

  it.each<[Record<string, unknown>, 'acknowledged' | 'saved' | 'unknown']>([
    [{ success: true }, 'acknowledged'],
    [{ success: true, saved: true }, 'saved'],
    [{ success: true, saved: true, failed: '' }, 'unknown'],
    [{ success: true, saved: true, warnings: [null] }, 'unknown'],
    [{ success: true, saved: true, unsavedCount: 1 }, 'unknown'],
    [{ success: true, saved: null }, 'unknown'],
  ])('classifies status from the same close receipt for %j', async (reply, state) => {
    await openWith();
    engine.push({ method: 'project.close', reply: ok(reply) });
    const result = await closeCoreProject();
    expect((await status()).latestCloseAttempt).toMatchObject({ state, attempt: 1 });
    expect(result.saved).toBe(state === 'saved' ? true : undefined);
  });

  it('reports a package save separately from pending plugin edits', async () => {
    await openWith();
    engine.push({ method: 'project.close', reply: ok({ success: true, saved: true,
      warnings: [{ code: 'SAVE_EDITS_PENDING' }] }) });
    await closeCoreProject();
    expect((await status()).latestCloseAttempt).toMatchObject({ state: 'saved', warningCount: 1 });
  });

  it('a refused close is told naming the project, kept for the headless status, and never reported clean', async () => {
    await openWith();
    engine.push({
      method: 'project.close',
      reply: ok({ success: true, saved: false, refused: REFUSED, unsavedCount: 3 }),
      events: [{ name: 'projectNotice', params: { kind: 'commitRefused', op: 'commit', ended: true, ...REFUSED } }],
    });
    const r = await closeCoreProject();
    expect(r).toMatchObject({ success: true, saved: false });
    expect(r.message).toBe('"Second Rain" closed with 3 edits that could not be saved: a file the project uses is missing ("kick.wav"). Nothing is lost: they are kept and replay the next time you open it, once the file is back; otherwise they are set aside and kept in the trash.');
    // told once (the ended notice during the close is told with the close's reply)
    expect(toasts.filter((t) => t.title === 'Closed without saving')).toHaveLength(1);
    expect(lastCoreProjectClose()).toMatchObject({ projectName: 'Second Rain', saved: false, refused: true, code: 'BLOB_MISSING', unsavedCount: 3, message: r.message });
    // D-499: headless with no project bound
    const s = await status();
    expect(s).toMatchObject({ bound: false, lastClose: { saved: false, message: r.message } });
  });

  it('a failed close flush is a write failure, not a clean save', async () => {
    await openWith();
    engine.push({ method: 'project.close', reply: ok({ success: true, saved: false, failed: 'EIO', unsavedCount: 2 }) });
    const r = await closeCoreProject();
    expect(r).toMatchObject({ success: true, saved: false });
    expect(r.message).toBe('"Second Rain" closed, but 2 edits could not be written, because the project\'s folder can\'t be written. What was written before is there when you open it again.');
    expect(toasts.find((t) => t.title === 'Closed without saving')?.type).toBe('error');
  });

  it('a clean close says saved', async () => {
    await openWith();
    engine.push({ method: 'project.close', reply: ok({ success: true }) });
    expect(await closeCoreProject()).toEqual({ success: true, acknowledged: true });
    expect(lastCoreProjectClose()).toBeNull();
  });

  it('commitRefused {ended: true} after the close names the closed project and is not kept on the next one', async () => {
    await openWith();
    engine.push({ method: 'project.close', reply: ok({ success: true }) });
    await closeCoreProject();
    engine.emit('projectNotice', { kind: 'commitRefused', op: 'commit', ended: true, ...REFUSED });
    const told = toasts.find((t) => t.title === 'Closed without saving');
    expect(told?.message).toMatch(/^"Second Rain" closed with edits that could not be saved/);
    expect(lastCoreProjectClose()).toMatchObject({ projectName: 'Second Rain', refused: true });
    // the same refusal again is not told twice
    engine.emit('projectNotice', { kind: 'commitRefused', op: 'commit', ended: true, ...REFUSED });
    expect(toasts.filter((t) => t.title === 'Closed without saving')).toHaveLength(1);
    await openWith();
    expect(getCurrentCoreProject()?.notices.some((n) => n.kind === 'commitRefused')).toBe(false);
  });
});

describe('D-499: project_get_status is served on a core project', () => {
  it('is core-routed with a handler', () => {
    expect(CORE_ROUTED_TOOLS).toContain('project_get_status');
    expect(classifyToolForCore('project_get_status')).toMatchObject({ core: 'native', route: 'core' });
    expect(typeof CORE_API_GAP_TOOL_HANDLERS.project_get_status).toBe('function');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// #233 item 10: a save point's SAVE_EDITS_PENDING warnings (the core's `warnings` on project.save / saveAs / close)
// ---------------------------------------------------------------------------------------------------------------

const PENDING = {
  code: 'SAVE_EDITS_PENDING',
  retryable: true,
  slotId: '85b5c28a-7413-4a5c-ac62-78bf754b2936',
  message:
    'The saved state of plugin slot 85b5c28a-7413-4a5c-ac62-78bf754b2936 does not include its latest parameter edits (its plugin did not take them within 5 s); they are kept in memory: play the scene for a moment, or save again',
};

describe('#233 item 10: save warnings parsed unchanged', () => {
  it('save, saveAs and close keep each warning with a code exactly as sent; malformed ones are dropped; none: no field', () => {
    const save = parseSaveReply(ok({ success: true, pluginsFlushed: 0, flushMs: 5001, warnings: [PENDING, 'junk', { message: 'no code' }] }));
    expect(save).toEqual({ ok: true, data: { nothingToSave: false, warnings: [PENDING] } });
    expect(parseSaveReply(ok({ success: true, pluginsFlushed: 1, flushMs: 12 }))).toEqual({ ok: true, data: { nothingToSave: false } });
    const as = parseSaveAsReply(ok({ success: true, path: '/m/B.sasproject', projectId: 'u2', committed: { generation: 4, lastSeq: 9 }, fallback: false, warnings: [PENDING] }));
    expect(as.ok && as.data.warnings).toEqual([PENDING]);
    const close = parseCloseReply(ok({ success: true, warnings: [PENDING] }));
    expect(close.ok && close.data && close.data.warnings).toEqual([PENDING]);
  });
});

describe('#233 item 10: the session tells save warnings and returns them', () => {
  it('an explicit save with SAVE_EDITS_PENDING succeeds, toasts the slot and the advice once, and carries the warning', async () => {
    await openWith();
    engine.push({ method: 'project.save', reply: ok({ success: true, generation: 4, lastSeq: 5, pluginsFlushed: 0, flushMs: 5001, warnings: [PENDING] }) });
    const r = await saveCoreProject();
    expect(r).toMatchObject({ success: true, warnings: [PENDING] });
    const told = toasts.filter((t) => t.title.startsWith('Plugin edits not saved'));
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ type: 'warning', title: 'Plugin edits not saved (1 plugin)' });
    expect(told[0].message).toContain(PENDING.slotId);
    expect(told[0].message).toMatch(/play the scene for a moment, or save again/);
  });

  it('a save with no warning tells nothing new and carries no field', async () => {
    await openWith();
    engine.push({ method: 'project.save', reply: ok({ success: true, generation: 4, lastSeq: 5, pluginsFlushed: 1, flushMs: 14 }) });
    const r = await saveCoreProject();
    expect(r.warnings).toBeUndefined();
    expect(toasts.filter((t) => t.title.startsWith('Plugin edits not saved'))).toHaveLength(0);
  });

  it.each<[Record<string, unknown>, true | undefined]>([
    [{ success: true, saved: true }, true],
    [{ success: true, saved: true, warnings: [] }, true],
    [{ success: true, saved: true, warnings: null }, undefined],
    [{ success: true, saved: true, warnings: { code: 'SAVE_EDITS_PENDING' } }, undefined],
    [{ success: true, saved: true, warnings: [{}] }, undefined],
    [{ success: true, saved: true, warnings: [null, PENDING] }, undefined],
    [{ success: true, saved: true, unsavedCount: '1' }, undefined],
    [{ success: true, saved: true, failed: true }, undefined],
    [{ success: true, saved: true, refused: 'yes' }, undefined],
    [{ success: true }, undefined],
    [{ success: true, saved: true, unsavedCount: 1 }, undefined],
    [{ success: true, saved: true, refused: true }, undefined],
  ])('reports only a confirmed clean commit on quit for %j', async (reply, saved) => {
    await openWith();
    engine.push({ method: 'project.close', reply: ok(reply) });
    const result = await closeCoreProjectForQuit();
    expect(result.success).toBe(true);
    expect(result.saved).toBe(saved);
    // What the next start tells as a missing last save: everything but a proof and the engine's plain word.
    expect(result.acknowledged).toBe(Object.keys(reply).length === 1 ? true : undefined);
  });

  it("the quit's close (the save on quit) logs and tells its warning and returns it", async () => {
    await openWith();
    const warned: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((m: unknown) => {
      warned.push(String(m));
    });
    engine.push({ method: 'project.close', reply: ok({ success: true, warnings: [PENDING] }) });
    const r = await closeCoreProjectForQuit();
    expect(r).toMatchObject({ success: true, warnings: [PENDING] });
    expect(toasts.filter((t) => t.title === 'Plugin edits not saved (1 plugin)')).toHaveLength(1);
    expect(warned.some((m) => m.includes('Plugin edits not saved') && m.includes(PENDING.slotId))).toBe(true);
  });
});

describe('#233 item 10 follow-up: export through the core', () => {
  it('parses project.export and keeps its warnings unchanged', () => {
    expect(parseExportReply(ok({ success: true, path: '/m/B.sasproject', generation: 3, lastSeq: 9, files: 4, lineBlobs: 0, bytes: 10, warnings: [PENDING] }))).toEqual({ ok: true, data: { path: '/m/B.sasproject', warnings: [PENDING] } });
    expect(parseExportReply(ok({ success: true, path: '/m/B.sasproject' }))).toEqual({ ok: true, data: { path: '/m/B.sasproject' } });
  });

  it('an export tells its save warning once and returns it; the open project stays', async () => {
    await openWith();
    engine.push({ method: 'project.export', reply: ok({ success: true, path: '/m/B.sasproject', warnings: [PENDING] }) });
    const r = await exportCoreProject('/m/B.sasproject');
    expect(r).toMatchObject({ success: true, filePath: '/m/B.sasproject', warnings: [PENDING] });
    expect(toasts.filter((t) => t.title === 'Plugin edits not saved (1 plugin)')).toHaveLength(1);
    expect(getCurrentCoreProject()?.path).toBe(pkg);
  });
});

