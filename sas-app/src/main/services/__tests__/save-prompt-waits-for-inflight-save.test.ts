/**
 * promptSaveIfDirty waits for an in-flight `.sas` document write before it answers (⌘S followed immediately by ⌘Q /
 * project switch), then returns 'clean' with no dialog. S-591C: the wait is kept as it was; the answer after it is
 * 'clean' whatever the dirty flag says (the legacy prompt could not show: no legacy project is ever bound, D-672).
 *
 * Sibling to save-prompt-service.test.ts (which owns the answers and the
 * single slot); electron is mocked NON-virtually per Test Discipline.
 */

import type { BrowserWindow } from 'electron';

jest.mock('electron', () => ({
  dialog: { showMessageBox: jest.fn() },
}));
jest.mock('../document-dirty-service', () => ({ isDocumentDirty: jest.fn() }));
jest.mock('../engine-save-guard', () => ({ isEngineSaveSuppressed: jest.fn(() => false) }));
jest.mock('../project-save-progress', () => ({ whenProjectDocumentSavesIdle: jest.fn() }));

import { dialog } from 'electron';
import { isDocumentDirty } from '../document-dirty-service';
import { whenProjectDocumentSavesIdle } from '../project-save-progress';
import { promptSaveIfDirty, __resetSavePromptForTesting } from '../save-prompt-service';

const showMessageBox = dialog.showMessageBox as jest.Mock;
const mockDirty = isDocumentDirty as jest.Mock;
const mockWhenIdle = whenProjectDocumentSavesIdle as jest.Mock;

const win = { isDestroyed: () => false } as unknown as BrowserWindow;

beforeEach(() => {
  jest.clearAllMocks();
  __resetSavePromptForTesting();
  mockDirty.mockReturnValue(true);
  mockWhenIdle.mockResolvedValue(undefined);
});

it('holds the answer until the in-flight save lands, then returns clean', async () => {
  let releaseSave: (() => void) | undefined;
  mockWhenIdle.mockReturnValue(
    new Promise<void>((resolve) => {
      releaseSave = resolve;
    })
  );

  let settled = false;
  const gate = promptSaveIfDirty(win, 'quit');
  void gate.then(() => {
    settled = true;
  });

  // Parked behind the in-flight save: no answer and no dialog yet.
  for (let i = 0; i < 5; i++) await Promise.resolve();
  expect(settled).toBe(false);
  expect(showMessageBox).not.toHaveBeenCalled();

  // The save lands and marked the document clean before the waiter resumes.
  mockDirty.mockReturnValue(false);
  releaseSave!();

  expect(await gate).toBe('clean');
  expect(showMessageBox).not.toHaveBeenCalled();
});

it('S-591C: a document still dirty after the wait answers clean too, with no prompt (no legacy project is ever bound)', async () => {
  expect(await promptSaveIfDirty(win, 'quit')).toBe('clean');
  expect(mockWhenIdle).toHaveBeenCalled();
  expect(showMessageBox).not.toHaveBeenCalled();
});
