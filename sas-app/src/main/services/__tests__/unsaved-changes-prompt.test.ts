/** @jest-environment node */
/** The question before the window leaves a project whose last changes could not be saved. */
import type { BrowserWindow, MessageBoxOptions } from 'electron';

const mockAsk = jest.fn();
jest.mock('electron', () => ({ dialog: { showMessageBox: (...args: unknown[]) => mockAsk(...args) } }));
let mockServer = false;
jest.mock('../../server-mode', () => ({ isServerMode: () => mockServer }));
const mockLeft = jest.fn();
jest.mock('../core-project-session', () => ({ unsavedInMemory: () => mockLeft() }));
const mockSaveAs = jest.fn();
jest.mock('../../ipc-handlers/project-lifecycle', () => ({ saveOpenProjectAs: () => mockSaveAs() }));

import { tellCoreWriteResumed } from '../core-project-state';
import { askAboutUnsaved, endUnsavedQuestion, unsavedQuestion } from '../unsaved-changes-prompt';

const one = { projectName: 'Song', changes: 1, cause: 'disk-full' as const };
let visible = true;
const win = { isVisible: () => visible } as unknown as BrowserWindow;
const press = (...answers: number[]): void => { for (const response of answers) mockAsk.mockResolvedValueOnce({ response }); };
const words = (): string[] => mockAsk.mock.calls.map((args: unknown[]) => (args[args.length - 1] as MessageBoxOptions).message);

beforeEach(() => {
  jest.resetAllMocks();
  mockServer = false; visible = true;
  mockLeft.mockResolvedValue(one);
});

it('asks nothing when everything is saved', async () => {
  mockLeft.mockResolvedValue(null);
  expect(await askAboutUnsaved(win, 'quit')).toBe('clean');
  expect(mockAsk).not.toHaveBeenCalled();
});

it('names the project, the cause and both ways to keep the change; Save As is the first button and Cancel the way out', () => {
  expect(unsavedQuestion(one, 'quit')).toEqual({
    type: 'warning', message: 'Your last change is not saved',
    detail: 'The last change to "Song" is not saved, because the disk is full.\n\nSave As… keeps it: choose a place with free space. Or make room on this disk first, then Save As… works here too.',
    buttons: ['Save As…', 'Quit without it', 'Cancel'], defaultId: 0, cancelId: 2, noLink: true,
  });
  const three = { projectName: 'Song', changes: 3, cause: 'not-writable' as const };
  expect(unsavedQuestion(three, 'open')).toMatchObject({
    message: 'Your last 3 changes are not saved',
    detail: 'The last 3 changes to "Song" are not saved, because the project\'s folder can\'t be written.\n\nSave As… keeps them: choose a folder that can be written.',
    buttons: ['Save As…', 'Open without the last 3 changes', 'Cancel'],
  });
  expect(unsavedQuestion({ ...one, cause: 'drive-gone' }, 'open').detail).toBe('The last change to "Song" is not saved, because the project\'s drive or folder is not there.\n\nConnect the drive again, or put the folder back where it was first, then Save As… keeps it.');
  expect((['switch', 'new', 'restart'] as const).map((reason) => unsavedQuestion(one, reason).buttons![1]))
    .toEqual(['Open without the last change', 'New project without the last change', 'Restart without it']);
});

it('goes on without the change only at its own button; closing the question is Cancel', async () => {
  press(1); expect(await askAboutUnsaved(win, 'open')).toBe('discarded');
  press(2); expect(await askAboutUnsaved(win, 'open')).toBe('cancelled');
  press(-1); expect(await askAboutUnsaved(win, 'open')).toBe('cancelled');
  expect(mockSaveAs).not.toHaveBeenCalled();
});

it('goes on after Save As; back from the file window it asks again, and a copy that did not work is told first', async () => {
  press(0, 0, 0, 0);
  mockSaveAs.mockResolvedValueOnce({ success: false, cancelled: true }).mockResolvedValueOnce({ success: false, error: 'No space there.' }).mockResolvedValueOnce({ success: true });
  expect(await askAboutUnsaved(win, 'quit')).toBe('saved');
  const question = 'Your last change is not saved';
  expect(words()).toEqual([question, question, 'Save As did not work', question]);
  expect(mockAsk.mock.calls[2]![1]).toMatchObject({ detail: 'No space there.' });
});

it('stands alone when the window is hidden, and is not asked where nobody can look', async () => {
  press(2); await askAboutUnsaved(win, 'quit');
  expect(mockAsk.mock.calls[0]![0]).toBe(win);
  visible = false;
  press(2); await askAboutUnsaved(win, 'quit');
  expect(mockAsk.mock.calls[1]).toHaveLength(1);
  mockServer = true;
  expect(await askAboutUnsaved(win, 'quit')).toBe('skipped');
  expect(mockAsk).toHaveBeenCalledTimes(2);
});

it('does not hold up a computer that shuts down, also where the system leaves the question standing', async () => {
  mockAsk.mockReturnValueOnce(new Promise(() => undefined));
  const answer = askAboutUnsaved(win, 'quit');
  await new Promise((next) => setTimeout(next, 5));
  endUnsavedQuestion();
  expect(await answer).toBe('skipped');
});

it('goes away and on by itself when the engine could save after all', async () => {
  mockAsk.mockImplementationOnce((_win: unknown, { signal }: MessageBoxOptions) => new Promise((resolve) => {
    signal!.addEventListener('abort', () => resolve({ response: 2 }));
  }));
  const answer = askAboutUnsaved(win, 'quit');
  await new Promise((next) => setTimeout(next, 5));
  mockLeft.mockResolvedValue(null);
  tellCoreWriteResumed();
  expect(await answer).toBe('clean');
});
