/**
 * Tests for the Save-changes gate.
 *
 * S-591C: the legacy prompt (Save / Don't Save / Cancel for the bound legacy project) and its `.sas` save are gone.
 * In production it never showed: no legacy project is ever bound (projectBindingService.getCurrentProject() is always
 * null, D-672), so the gate answered 'clean' with no dialog, dirty or not; the save it would have run
 * (project-document-save.ts) threw at its first getDatabase(). These cases pin those same answers.
 *
 * `electron` is mocked NON-virtually (it exists on disk; a virtual mock would
 * poison the worker's module-id cache — see sas-app/CLAUDE.md Test Discipline).
 */

import * as fs from 'fs';
import * as path from 'path';
import type { BrowserWindow } from 'electron';

jest.mock('electron', () => ({
  dialog: { showMessageBox: jest.fn(), showSaveDialog: jest.fn() },
}));
let mockCoreOpen = false;
jest.mock('../core-project-state', () => ({ isCoreProjectOpen: () => mockCoreOpen }));
const mockAsk = jest.fn();
jest.mock('../unsaved-changes-prompt', () => ({ askAboutUnsaved: (...args: unknown[]) => mockAsk(...args) }));
jest.mock('../document-dirty-service', () => ({ isDocumentDirty: jest.fn(() => true) }));

import { dialog } from 'electron';
import { promptSaveIfDirty, __resetSavePromptForTesting } from '../save-prompt-service';

const showMessageBox = dialog.showMessageBox as jest.Mock;
const showSaveDialog = dialog.showSaveDialog as jest.Mock;

const win = { isDestroyed: () => false } as unknown as BrowserWindow;

beforeEach(() => {
  jest.clearAllMocks();
  __resetSavePromptForTesting();
});

describe('answers (no dialog)', () => {
  it('returns skipped with no window (headless)', async () => {
    expect(await promptSaveIfDirty(null, 'quit')).toBe('skipped');
    expect(showMessageBox).not.toHaveBeenCalled();
  });

  it('returns skipped when the window is destroyed', async () => {
    const dead = { isDestroyed: () => true } as unknown as BrowserWindow;
    expect(await promptSaveIfDirty(dead, 'switch')).toBe('skipped');
  });

  it.each(['quit', 'switch', 'open', 'new'] as const)(
    "S-591C: a dirty document with a window answers 'clean' for %s, with no prompt and no save dialog",
    async (reason) => {
      expect(await promptSaveIfDirty(win, reason)).toBe('clean');
      expect(showMessageBox).not.toHaveBeenCalled();
      expect(showSaveDialog).not.toHaveBeenCalled();
    }
  );
});

describe('single-slot', () => {
  it('coalesces concurrent calls onto one answer', async () => {
    const a = promptSaveIfDirty(win, 'quit');
    const b = promptSaveIfDirty(win, 'quit');
    expect(b).toBe(a);
    expect(await promptSaveIfDirty(win, 'switch')).toBe('clean');
    expect(await a).toBe('clean');
    // The slot is free again once the answer lands.
    expect(promptSaveIfDirty(win, 'quit')).not.toBe(a);
  });
});

it('an open core project is asked about once, and "without the change" opens only the door that asked', async () => {
  mockCoreOpen = true;
  let answer!: (said: string) => void;
  mockAsk.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
  const open = promptSaveIfDirty(win, 'open');
  const quit = promptSaveIfDirty(win, 'quit');
  await new Promise((next) => setTimeout(next, 5));
  answer('discarded');
  expect([await open, await quit]).toEqual(['discarded', 'cancelled']);
  expect(mockAsk.mock.calls).toEqual([[win, 'open']]);
  mockCoreOpen = false;
});

describe('S-591C: the legacy save stays gone', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'save-prompt-service.ts'), 'utf8');

  it('imports neither the legacy document save, the legacy binding, the music database nor a dialog', () => {
    const imports = [...src.matchAll(/(?:from|import\(|require\()\s*'([^']+)'/g)].map((m) => m[1]);
    expect(imports.sort()).toEqual(['./core-project-state', './project-save-progress', './unsaved-changes-prompt', 'electron']);
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(/\bdialog\b|showMessageBox|showSaveDialog|getCurrentProject|getDatabase/);
    expect(code).toMatch(/import type \{ BrowserWindow \} from 'electron';/);
  });

  it('the legacy document-save and export modules are deleted', () => {
    for (const f of ['project-document-save.ts', 'project-export-service.ts', 'project-dependencies-service.ts']) {
      expect([f, fs.existsSync(path.join(__dirname, '..', f))]).toEqual([f, false]);
    }
  });
});
