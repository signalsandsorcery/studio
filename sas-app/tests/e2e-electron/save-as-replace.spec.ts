import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { expect, test } from './fixtures/electron-fixture';
import { exerciseSaveAsReplace, type SaveAsReplaceHost } from '../flows/save-as-replace';
import { isolated } from './isolated-profile';

type Result = { success: boolean; error?: string; message?: string; changes?: { replaced?: boolean } };
/** `tools:execute` wraps the tool's own answer in `result`; a call that threw has none. */
type Reply = { success: boolean; error?: string; result?: Result };
type Studio = { electronAPI: {
  binding: { newProject(): Promise<{ success: boolean }> };
  tools: { execute(method: string, params: Record<string, unknown>): Promise<Reply> };
} };
type Asked = { __replaceQuestion?: { answer: boolean; asked: string[]; approvals: string[] } };

const EXT = '.sasproject';

test.describe('Save As onto an existing project in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('replaces only a name the user confirmed, asks in the extension gap, and a tool call says replace itself', async ({ page, electronApp }, info) => {
    const root = await mkdtemp(info.outputPath('replace-'));
    const made = await page.evaluate(() => (window as unknown as Studio).electronAPI.binding.newProject());
    expect(made.success).toBe(true);
    await page.reload();

    // Only the native windows are substituted: the OS picker, the app's own replace question and the approval a
    // tool call that cannot be undone asks for. The real IPC handler decides when to ask, the real approval gate
    // runs, and the real Core copies, swaps and deletes.
    await electronApp.evaluate(({ dialog }) => {
      const state = { answer: false, asked: [] as string[], approvals: [] as string[] };
      (globalThis as Asked).__replaceQuestion = state;
      const original = dialog.showMessageBox.bind(dialog) as (...args: unknown[]) => Promise<{ response: number; checkboxChecked: boolean }>;
      dialog.showMessageBox = (async (...args: unknown[]) => {
        const options = args[args.length - 1] as { message?: string; detail?: string; buttons?: string[] };
        const pressed = (button: string) => ({ response: (options.buttons ?? []).indexOf(button), checkboxChecked: false });
        if (/already exists\. Do you want to replace it\?$/.test(options.message ?? '')) {
          state.asked.push(options.message ?? '');
          return pressed(state.answer ? 'Replace' : 'Cancel');
        }
        if (options.message === 'Approve irreversible operation: project_save_as') {
          state.approvals.push(options.detail ?? '');
          return pressed('Allow');
        }
        return original(...args);
      }) as typeof dialog.showMessageBox;
    });

    const host: SaveAsReplaceHost = {
      extension: EXT,
      pick: name => electronApp.evaluate(({ dialog }, filePath) => {
        const original = dialog.showSaveDialog;
        dialog.showSaveDialog = async () => {
          dialog.showSaveDialog = original;
          return { canceled: false, filePath };
        };
      }, path.join(root, name)),
      answerReplaceQuestion: replace => electronApp.evaluate((_electron, answer) => {
        (globalThis as Asked).__replaceQuestion!.answer = answer;
      }, replace),
      questions: () => electronApp.evaluate(() => [...(globalThis as Asked).__replaceQuestion!.asked]),
      // The package on disk, read here and not through the app.
      storedIdentity: async name => {
        try {
          return (JSON.parse(await readFile(path.join(root, name + EXT, 'project.json'), 'utf8')) as { id?: string }).id ?? null;
        } catch {
          return null;
        }
      },
      saveAs: async (name, replace) => {
        const reply = await page.evaluate(([outputPath, replace]) => (window as unknown as Studio).electronAPI.tools.execute(
          'project_save_as', replace === undefined ? { outputPath } : { outputPath, replace }),
          [path.join(root, name), replace] as const);
        const result = reply.result ?? { success: false, error: reply.error };
        return { success: result.success, error: result.error, message: result.message, replaced: result.changes?.replaced };
      },
    };
    await exerciseSaveAsReplace(page, host);

    // Desktop only: each headless call was put to the user before it ran, and the second said replace.
    const approvals = await electronApp.evaluate(() => [...(globalThis as Asked).__replaceQuestion!.approvals]);
    expect(approvals).toHaveLength(2);
    expect(approvals[0]).not.toContain('"replace":');
    expect(approvals[1]).toContain('"replace":true');

    // Desktop only: the folder holds the two projects and nothing else once the replaced ones are deleted.
    await expect.poll(async () => (await readdir(root)).sort(), { timeout: 15_000 }).toEqual(['Night Train' + EXT, 'Été  v1.2' + EXT].sort());
  });
});
