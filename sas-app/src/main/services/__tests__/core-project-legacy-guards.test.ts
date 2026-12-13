/**
 * S-483 (red team S11, N8): with a core project open, the legacy save machinery stays out of the core's way.
 *   - scheduleProjectSave arms nothing (the core commits itself; doc 12 §2.2 Autosave);
 *   - a legacy save armed BEFORE the core project opened is dropped when its timer fires (N8);
 *   - the unsaved-changes prompt answers 'clean' without a dialog (doc 12 §6 Q8).
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { BrowserWindow } from 'electron';

jest.mock('electron', () => ({ dialog: { showMessageBox: jest.fn() } }));
jest.mock('../document-dirty-service', () => ({ isDocumentDirty: jest.fn(() => true) }));

import { dialog } from 'electron';
import { scheduleProjectSave, __resetDebouncedProjectSaveForTesting } from '../debounced-project-save';
import { __resetEngineSaveGuardForTesting } from '../engine-save-guard';
import { promptSaveIfDirty, __resetSavePromptForTesting } from '../save-prompt-service';
import { setCurrentCoreProject, type CoreProjectState } from '../core-project-state';
import type { EngineClient } from '../../../audio-engine/engine-client';

const core: CoreProjectState = {
  id: 'core:/m/A.sasproject',
  path: '/m/A.sasproject',
  uuid: 'u-a',
  name: 'A',
  tempo: 120,
  mode: 'readWrite',
  readOnly: false,
  readOnlyWhy: null,
  seq: 1,
  committed: { generation: 1, lastSeq: 1 },
  notices: [],
  openedAt: 0,
};

function engine(): { projectSave: jest.Mock } {
  return { projectSave: jest.fn(() => Promise.resolve({ ok: true, data: { success: true } })) as unknown as jest.Mock };
}

beforeEach(() => {
  __resetDebouncedProjectSaveForTesting();
  __resetEngineSaveGuardForTesting();
  __resetSavePromptForTesting();
  setCurrentCoreProject(null);
});

afterEach(() => {
  setCurrentCoreProject(null);
  __resetDebouncedProjectSaveForTesting();
  jest.useRealTimers();
});

describe('autosave with a core project open', () => {
  it('scheduleProjectSave arms nothing', async () => {
    jest.useFakeTimers();
    setCurrentCoreProject(core);
    const e = engine();
    scheduleProjectSave(e as unknown as EngineClient);
    // Nothing is armed at all (not merely dropped later by runPendingSave's own guard: memory note "mutant masked by
    // a 2nd safety layer").
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(e.projectSave).not.toHaveBeenCalled();
  });

  it('a legacy save armed before the core project opened is dropped when its timer fires (N8)', async () => {
    jest.useFakeTimers();
    const e = engine();
    scheduleProjectSave(e as unknown as EngineClient);
    setCurrentCoreProject(core);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(e.projectSave).not.toHaveBeenCalled();
  });

  it('control: with no core project the same schedule saves', async () => {
    jest.useFakeTimers();
    const e = engine();
    scheduleProjectSave(e as unknown as EngineClient);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(e.projectSave).toHaveBeenCalledTimes(1);
  });
});

describe('the save prompt with a core project open', () => {
  const win = { isDestroyed: () => false } as unknown as BrowserWindow;

  it("answers 'clean' with no dialog", async () => {
    setCurrentCoreProject(core);
    expect(await promptSaveIfDirty(win, 'quit')).toBe('clean');
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });

  it("S-591C: with no core project it answers 'clean' too, with no dialog (no legacy project is ever bound, D-672)", async () => {
    expect(await promptSaveIfDirty(win, 'quit')).toBe('clean');
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });
});
