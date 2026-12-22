import { expect, type Page } from '@playwright/test';
import { expectProjectTitle, projectCommand } from './project-menu';

/*
 * Save As onto a project that already exists. The rule both hosts keep: an existing project is replaced only when the
 * user confirmed that exact final name.
 *   - The host's picker confirms the name it returns, as an OS save dialog does.
 *   - When the app adds the project extension to what the picker returned and a project of that longer name exists,
 *     the app asks its own question. It neither refuses nor assumes.
 *   - A headless Save As replaces only when its caller says so.
 * The renderer and the document are shared. The picker, the question's window and the storage belong to the host.
 */

export interface SaveAsReplaceHost {
  /** The next Save As picker returns `name` in the test's own folder, spelled as given (with or without the extension). */
  pick(name: string): Promise<void>;
  /** How the app's own replace question is answered from now on. */
  answerReplaceQuestion(replace: boolean): Promise<void>;
  /** Every replace question the app has asked so far, in order. */
  questions(): Promise<string[]>;
  /** The identity of the project stored under `name`, read from storage and not from the open document. Null when none is stored. */
  storedIdentity(name: string): Promise<string | null>;
  /** One headless Save As to `name` (the host's tool or API call). Where the host asks the user to approve such a call, the user approves. */
  saveAs(name: string, replace?: boolean): Promise<{ success: boolean; error?: string; message?: string; replaced?: boolean }>;
  /** The extension the app adds to a project name, with its dot. */
  extension: string;
}

type Track = { id: string; name: string };
type Studio = { electronAPI: {
  binding: { getState(): Promise<{ boundProject?: { projectId: string; projectName: string; documentId?: string } }> };
  projectBinding: unknown;
  pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[]): Promise<T> };
} };

const plugin = '@signalsandsorcery/synth-generator';

// The document's own identity. Desktop's projectId is the package path, which a replace keeps, so it also reports
// documentId. A host whose projectId is the identity reports only that.
const open = (page: Page) => page.evaluate(async () => {
  const bound = (await (window as unknown as Studio).electronAPI.binding.getState()).boundProject;
  return { name: bound?.projectName ?? null, identity: bound?.documentId ?? bound?.projectId ?? null };
});
const trackNames = (page: Page) => page.evaluate(async plugin =>
  (await (window as unknown as Studio).electronAPI.pluginHost.invoke<Track[]>(plugin, 'getPluginTracks', []))
    .map(track => track.name).sort(), plugin);
const addTrack = (page: Page, name: string) => page.evaluate(async ({ plugin, name }) => {
  await (window as unknown as Studio).electronAPI.pluginHost.invoke<Track>(plugin, 'createTrack', [{ name, role: 'lead' }]);
}, { plugin, name });

/** The open project is `name`; returns its identity. */
async function expectOpen(page: Page, name: string): Promise<string> {
  await expect.poll(async () => (await open(page)).name).toBe(name);
  await expectProjectTitle(page, name);
  const { identity } = await open(page);
  expect(identity).toBeTruthy();
  return identity as string;
}

/**
 * Start from a new project. `first` and `second` are project names without the extension. Names with spaces, dots
 * and letters outside ASCII are welcome: they are used as given.
 */
export async function exerciseSaveAsReplace(page: Page, host: SaveAsReplaceHost, first = 'Night Train', second = 'Été  v1.2') {
  await page.waitForFunction(() => !!(window as unknown as Partial<Studio>).electronAPI?.projectBinding);
  const ext = host.extension;
  await host.answerReplaceQuestion(false);

  // Two projects on disk: `first` holds one track, `second` holds two.
  await addTrack(page, 'Old');
  await host.pick(first + ext);
  await projectCommand(page, 'Save As...');
  const firstOld = await expectOpen(page, first);
  expect(await host.storedIdentity(first)).toBe(firstOld);
  await host.pick(second + ext);
  await projectCommand(page, 'Save As...');
  const secondOld = await expectOpen(page, second);
  expect(secondOld).not.toBe(firstOld);
  await addTrack(page, 'New');
  await expect.poll(() => trackNames(page)).toEqual(['New', 'Old']);

  // The exact name: the picker's own question was the confirmation, so the app asks nothing and replaces.
  await host.pick(first + ext);
  await projectCommand(page, 'Save As...');
  await expect.poll(async () => (await open(page)).identity).not.toBe(secondOld);
  const firstNew = await expectOpen(page, first);
  expect(firstNew, 'The copy has an identity of its own').not.toBe(firstOld);
  expect(await host.questions(), 'The app asks only when it changed the name').toEqual([]);
  await expect.poll(() => trackNames(page)).toEqual(['New', 'Old']);
  await expect.poll(() => host.storedIdentity(first), 'The stored project is the copy').toBe(firstNew);
  expect(await host.storedIdentity(second), 'The source is kept').toBe(secondOld);
  await page.reload();
  expect(await expectOpen(page, first)).toBe(firstNew);
  await expect.poll(() => trackNames(page)).toEqual(['New', 'Old']);

  // The extension gap, answered Cancel: the picker confirmed the short name, so the app asks about the long one.
  await addTrack(page, 'Third');
  await expect.poll(() => trackNames(page)).toEqual(['New', 'Old', 'Third']);
  await host.pick(second);
  await projectCommand(page, 'Save As...');
  await expect.poll(async () => (await host.questions()).length).toBe(1);
  expect((await host.questions())[0]).toContain(second + ext);
  expect(await open(page)).toEqual({ name: first, identity: firstNew });
  expect(await host.storedIdentity(second), 'Cancel leaves the project that is there').toBe(secondOld);

  // The same pick, answered Replace.
  await host.answerReplaceQuestion(true);
  await host.pick(second);
  await projectCommand(page, 'Save As...');
  await expect.poll(async () => (await open(page)).identity).not.toBe(firstNew);
  const secondNew = await expectOpen(page, second);
  expect(secondNew).not.toBe(secondOld);
  expect(await host.questions()).toHaveLength(2);
  await expect.poll(() => host.storedIdentity(second)).toBe(secondNew);
  await expect.poll(() => trackNames(page)).toEqual(['New', 'Old', 'Third']);
  expect(await host.storedIdentity(first)).toBe(firstNew);

  // The open project's own name: refused in words, and it stays as it is.
  await host.pick(second + ext);
  await projectCommand(page, 'Save As...');
  await expect(page.getByText('That is the project you have open now', { exact: false }).first()).toBeVisible();
  expect(await open(page)).toEqual({ name: second, identity: secondNew });
  expect(await host.storedIdentity(second)).toBe(secondNew);

  // Headless: an existing project is kept unless the caller says replace.
  const kept = await host.saveAs(first);
  expect(kept.success, 'Without replace an existing project is never touched').toBe(false);
  expect(await host.storedIdentity(first)).toBe(firstNew);
  expect(await open(page)).toEqual({ name: second, identity: secondNew });
  const replaced = await host.saveAs(first, true);
  expect(replaced.success, replaced.error ?? replaced.message).toBe(true);
  expect(replaced.replaced).toBe(true);
  await expect.poll(async () => (await open(page)).identity).not.toBe(secondNew);
  const firstLast = await expectOpen(page, first);
  expect(firstLast).not.toBe(firstNew);
  await expect.poll(() => host.storedIdentity(first)).toBe(firstLast);
  await expect.poll(() => trackNames(page)).toEqual(['New', 'Old', 'Third']);
  expect(await host.questions(), 'A headless call asks nobody').toHaveLength(2);
}
