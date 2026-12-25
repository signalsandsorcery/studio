/**
 * @jest-environment node
 *
 * S-527 (core `s506-aclip` 02cc131, S-520; Steve, D-400: only on the user's explicit action): "Empty set-aside
 * edits" on a project of the Rust core. The fake core serves `project.emptyTrash {confirm: true}` -> `{success, files,
 * bytes}` and its refusals in the core's shape (INVALID_PARAMS, NO_PROJECT, READ_ONLY, ENGINE_BUSY closing,
 * TRASH_NOT_EMPTIED {why}); the app asks a confirm naming the files and bytes, sends nothing on a no, words every
 * refusal, and offers the action from the binding state and the core's `trashLarge` notice. A legacy project never
 * reaches it. No engine, no DB; the package is a temp folder.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

const ipcHandlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
const mockShowMessageBox = jest.fn<(...args: unknown[]) => Promise<{ response: number }>>();
jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>): void => {
      ipcHandlers.set(channel, handler);
    },
    on: (): void => undefined,
    removeHandler: (): void => undefined,
  },
  dialog: { showMessageBox: (...args: unknown[]): Promise<{ response: number }> => mockShowMessageBox(...args) },
}));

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
import { coreAppDataClient, CORE_APP_DATA_METHODS } from '../core-app-data';
import { CORE_APP_DATA_WIRE_METHODS } from '../../../audio-engine/engine-mixins/scene-project-midi';
import { coreBindingState, coreEmptyTrashOffer, emptyCoreProjectTrash, type CoreEmptyTrashQuestion } from '../core-project-session';
import { getCurrentCoreProject, setCurrentCoreProject, updateCurrentCoreProject } from '../core-project-state';
import { emptyTrashQuestion, emptyTrashRefusalText, readCoreTrashTotals } from '../core-trash';
import { EMPTY_TRASH_ACTION_LABEL, noticeBanner } from '../core-project-notices';
import { CORE_AWARE_IPC_CHANNELS, coreIpcRefusal, shouldGateIpcChannel } from '../project-write-gate';
import { EXCLUDED_CHANNELS } from '../../tools/tool-coverage-ledger';

let fake: FakeCoreS6;
let pkg: string;

const TAIL = 'intents.jsonl.tail-4-9.1700000000';
const GC = 'audio%2Fold.wav.1700000001';

function writeTrash(): void {
  fs.mkdirSync(path.join(pkg, 'trash'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'trash', TAIL), Buffer.alloc(3 * 1024 * 1024));
  fs.writeFileSync(path.join(pkg, 'trash', GC), Buffer.alloc(1024));
}

function emptyCalls(): Array<Record<string, unknown>> {
  return fake.calls.filter((c) => c.method === 'project.emptyTrash').map((c) => c.params);
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  pkg = fs.mkdtempSync(path.join(os.tmpdir(), 's527-pkg-')) + '.sasproject';
  fs.mkdirSync(pkg);
  fake = installFakeCoreS6(new FakeCoreS6());
  fake.trashDir = path.join(pkg, 'trash');
  const st = getCurrentCoreProject();
  if (st) setCurrentCoreProject({ ...st, path: pkg, setAside: { files: 1, bytes: 3 * 1024 * 1024, canEmpty: true } });
  writeTrash();
  mockShowMessageBox.mockReset();
});

afterEach(() => {
  uninstallFakeCoreS6();
  fs.rmSync(pkg, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('the wire: project.emptyTrash in the core\'s shape', () => {
  it('the client sends exactly {confirm: true} (no actor) and reads {files, bytes}', async () => {
    const r = await coreAppDataClient().emptyTrash();
    expect(r).toEqual({ ok: true, data: { files: 2, bytes: 3 * 1024 * 1024 + 1024 } });
    expect(emptyCalls()).toEqual([{ confirm: true }]);
    expect(fs.readdirSync(path.join(pkg, 'trash'))).toEqual([]);
  });

  it('the fake refuses what the core refuses', async () => {
    expect(await fake.coreAppDataCall('project.emptyTrash', {})).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect(await fake.coreAppDataCall('project.emptyTrash', { confirm: true, actor: 'app' })).toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    fake.switchWaiting = true;
    expect(await fake.coreAppDataCall('project.emptyTrash', { confirm: true })).toMatchObject({ ok: false, errorCode: 'ENGINE_BUSY', details: { why: 'closing' } });
    fake.switchWaiting = false;
    fake.noProject = true;
    expect(await fake.coreAppDataCall('project.emptyTrash', { confirm: true })).toMatchObject({ ok: false, errorCode: 'NO_PROJECT' });
    fake.noProject = false;
    fake.failEmptyTrash = 'EACCES';
    expect(await fake.coreAppDataCall('project.emptyTrash', { confirm: true })).toMatchObject({ ok: false, errorCode: 'TRASH_NOT_EMPTIED', details: { why: 'EACCES' } });
  });

  it('the engine forwards it (both allow-lists agree) with the project I/O bound', () => {
    expect(CORE_APP_DATA_METHODS).toContain('project.emptyTrash');
    expect(CORE_APP_DATA_WIRE_METHODS.has('project.emptyTrash')).toBe(true);
  });
});

describe('emptyCoreProjectTrash: only on a yes, a confirm that names files and bytes', () => {
  it('the confirm names the files and the bytes; a no sends nothing and deletes nothing', async () => {
    const asked: CoreEmptyTrashQuestion[] = [];
    const r = await emptyCoreProjectTrash(async (q) => {
      asked.push(q);
      return false;
    });
    expect(r).toEqual({ success: false, cancelled: true, userMessage: 'Nothing was deleted.' });
    expect(asked).toHaveLength(1);
    expect(asked[0].detail).toBe(
      "This deletes 2 files (3 MB) for good, 1 set of set-aside edits among them. Set-aside edits can't be restored after this. Nothing else in the project changes."
    );
    expect(asked[0].confirmLabel).toBe('Empty set-aside edits');
    expect(emptyCalls()).toEqual([]);
    expect(fs.readdirSync(path.join(pkg, 'trash')).sort()).toEqual([GC, TAIL].sort());
  });

  it('a yes empties it; the set-aside count is read again and the trashLarge notices go', async () => {
    updateCurrentCoreProject({ notices: [{ kind: 'trashLarge', bytes: 2 * 1024 ** 3, tails: 1 }, { kind: 'upgraded' }] });
    const r = await emptyCoreProjectTrash(async () => true);
    expect(r).toEqual({ success: true, files: 2, bytes: 3 * 1024 * 1024 + 1024, userMessage: "Emptied the project's trash: 2 files deleted (3 MB freed)." });
    expect(emptyCalls()).toEqual([{ confirm: true }]);
    const cur = getCurrentCoreProject();
    expect(cur?.setAside).toBeNull();
    expect(cur?.notices.map((n) => n.kind)).toEqual(['upgraded']);
    expect(coreEmptyTrashOffer(cur as NonNullable<typeof cur>)).toBeNull();
  });

  it('an empty trash: no confirm, no call', async () => {
    fs.rmSync(path.join(pkg, 'trash'), { recursive: true, force: true });
    const confirm = jest.fn(async (): Promise<boolean> => true);
    expect(await emptyCoreProjectTrash(confirm)).toMatchObject({ success: true, files: 0, userMessage: "The project's trash was already empty." });
    expect(confirm).not.toHaveBeenCalled();
    expect(emptyCalls()).toEqual([]);
  });

  it('a read-only document is refused before the confirm', async () => {
    updateCurrentCoreProject({ readOnly: true, readOnlyWhy: 'formatNewer' });
    const confirm = jest.fn(async (): Promise<boolean> => true);
    expect(await emptyCoreProjectTrash(confirm)).toEqual({ success: false, errorCode: 'READ_ONLY', userMessage: "This project is read-only (formatNewer), so its trash can't be emptied." });
    expect(confirm).not.toHaveBeenCalled();
    expect(emptyCalls()).toEqual([]);
  });

  it('the core\'s refusals come back in words', async () => {
    fake.failEmptyTrash = 'Permission denied';
    expect(await emptyCoreProjectTrash(async () => true)).toEqual({
      success: false,
      errorCode: 'TRASH_NOT_EMPTIED',
      userMessage: 'The trash could not be emptied (Permission denied). Some of its files may already be gone; the rest of the project is unchanged.',
    });
    fake.switchWaiting = true;
    expect(await emptyCoreProjectTrash(async () => true)).toMatchObject({
      success: false,
      errorCode: 'PROJECT_CLOSING',
      userMessage: 'The project is closing, so its trash was not emptied. Open it again and retry.',
    });
    expect(emptyTrashRefusalText('NO_PROJECT', 'x')).toBe('No project is open in the engine, so there is no trash to empty.');
    expect(emptyTrashRefusalText('INVALID_PARAMS', 'x')).toBe('The engine empties the trash only on an explicit confirmation; nothing was deleted.');
    expect(emptyTrashRefusalText('ENGINE_BUSY', 'x', { why: 'closing' })).toMatch(/closing/);
  });

  it('a project switch during the confirm: nothing is sent', async () => {
    const r = await emptyCoreProjectTrash(async () => {
      const st = getCurrentCoreProject();
      if (st) setCurrentCoreProject({ ...st, id: 'core:/elsewhere.sasproject' });
      return true;
    });
    expect(r).toMatchObject({ success: false, errorCode: 'PROJECT_CHANGED' });
    expect(emptyCalls()).toEqual([]);
  });

  it('no core project (a legacy one): refused without any call', async () => {
    setCurrentCoreProject(null);
    const confirm = jest.fn(async (): Promise<boolean> => true);
    expect(await emptyCoreProjectTrash(confirm)).toMatchObject({ success: false, errorCode: 'NO_PROJECT' });
    expect(confirm).not.toHaveBeenCalled();
    expect(emptyCalls()).toEqual([]);
  });
});

describe('where the action is offered', () => {
  it('the binding state offers it with the set-aside words; read-only: shown, not available', () => {
    const cur = getCurrentCoreProject();
    if (!cur) throw new Error('no project');
    expect(coreBindingState(cur, true).boundProject.emptyTrash).toEqual({
      available: true,
      text: "1 set of set-aside edits is kept in this project's trash (3 MB) until you empty it.",
    });
    expect(coreEmptyTrashOffer({ ...cur, readOnly: true })).toMatchObject({ available: false });
    expect(coreEmptyTrashOffer({ ...cur, setAside: null, notices: [] })).toBeNull();
  });

  it('the core\'s trashLarge notice offers it (and the menu shows it with nothing set aside)', () => {
    const b = noticeBanner({ kind: 'trashLarge', bytes: 1536 * 1024 * 1024, tails: 2 });
    expect(b).toEqual({
      severity: 'warning',
      title: "The project's trash is large",
      message: `This project's trash holds 1536 MB (2 sets of set-aside edits). To free the space, choose ${EMPTY_TRASH_ACTION_LABEL} in the project menu; nothing is deleted until you confirm.`,
      sticky: false,
    });
    const cur = getCurrentCoreProject();
    if (!cur) throw new Error('no project');
    expect(coreEmptyTrashOffer({ ...cur, setAside: null, notices: [{ kind: 'trashLarge', bytes: 1536 * 1024 * 1024, tails: 0 }] })).toEqual({
      available: true,
      text: "This project's trash holds 1536 MB.",
    });
  });

  it('the trash totals count every file in trash/ (what the core deletes)', () => {
    expect(readCoreTrashTotals(pkg)).toEqual({ files: 2, bytes: 3 * 1024 * 1024 + 1024 });
    expect(readCoreTrashTotals(path.join(pkg, 'nope'))).toBeNull();
    expect(emptyTrashQuestion({ files: 1, bytes: 10 }, null).detail).toBe(
      "This deletes 1 file (1 KB) for good. Set-aside edits can't be restored after this. Nothing else in the project changes."
    );
  });

  it('the files of a damaged last save in it are named before they are deleted', () => {
    fs.writeFileSync(path.join(pkg, 'trash', 'manifest.json.1798160000'), '{}');
    const totals = readCoreTrashTotals(pkg)!;
    expect(totals).toMatchObject({ files: 3, damagedSave: true });
    expect(emptyTrashQuestion(totals, null).detail).toContain('for good. The files of the last save, which was damaged, are among them: look first whether the project has your last changes. ');
  });
});

describe('the IPC door: user approval only', () => {
  it('a user-approval channel (no tool reaches it), core-aware, refused by the gate on a read-only document', () => {
    expect(EXCLUDED_CHANNELS['coreProject:emptyTrash']?.reason).toBe('user-approval');
    expect(shouldGateIpcChannel('coreProject:emptyTrash')).toBe(true);
    expect(CORE_AWARE_IPC_CHANNELS.has('coreProject:emptyTrash')).toBe(true);
    expect(coreIpcRefusal('coreProject:emptyTrash')).toBeNull();
    updateCurrentCoreProject({ readOnly: true, readOnlyWhy: 'formatNewer' });
    expect(coreIpcRefusal('coreProject:emptyTrash')).toMatchObject({ errorCode: 'read_only_project' });
  });

  it('the door asks the native confirm (Cancel is the default) and empties only on its first button', async () => {
    const { coreEmptyTrashIpc } = await import('../core-empty-trash-ipc');
    mockShowMessageBox.mockResolvedValueOnce({ response: 1 });
    expect(await coreEmptyTrashIpc(mockShowMessageBox)).toMatchObject({ success: false, cancelled: true });
    expect(emptyCalls()).toEqual([]);
    const opts = mockShowMessageBox.mock.calls[0][0] as { buttons: string[]; defaultId: number; cancelId: number; detail: string };
    expect(opts.buttons).toEqual(['Empty set-aside edits', 'Cancel']);
    expect(opts).toMatchObject({ defaultId: 1, cancelId: 1 });
    expect(opts.detail).toMatch(/2 files \(3 MB\)/);
    mockShowMessageBox.mockResolvedValueOnce({ response: 0 });
    expect(await coreEmptyTrashIpc(mockShowMessageBox)).toMatchObject({ success: true, files: 2 });
    expect(emptyCalls()).toEqual([{ confirm: true }]);
  });

  it('on a legacy project the door answers without a dialog or a call', async () => {
    const { coreEmptyTrashIpc } = await import('../core-empty-trash-ipc');
    setCurrentCoreProject(null);
    expect(await coreEmptyTrashIpc(mockShowMessageBox)).toMatchObject({ success: false, errorCode: 'NOT_A_CORE_PROJECT' });
    expect(mockShowMessageBox).not.toHaveBeenCalled();
    expect(emptyCalls()).toEqual([]);
  });
});
