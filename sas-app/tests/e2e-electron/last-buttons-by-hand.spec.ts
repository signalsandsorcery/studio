import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import archiver from 'archiver';
import type { ElectronApplication, Page } from '@playwright/test';
import { accountService } from './account-service';
import { arrangement, arrangeSong, listenToBars } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { appFolder, MAC } from './this-computer';
import { allow, compose, tool } from './tones';

/** Buttons that no other test presses. What would change this computer or load gigabytes is a stand-in here. */

/** One part of the built app, as the main process has it. */
type Pack = { packId: string; displayName: string; downloadUrl: string; expectedVersion: string; installSubdir: string; sizeBytes: number; sha256?: string; installedSizeBytes?: number };
type Main = { mainModule: { require(path: string): { ALL_PACKS: Pack[]; getPackById(id: string): Pack } } };

const settings = async (page: Page, title: string): Promise<void> => {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByText(title, { exact: true }).click();
};

test.describe('The last buttons, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(170_000);

  test('one section of the song goes round until it is let go, and a section is kept in the library under a name', async ({ page }, info) => {
    const song = await arrangeSong(page, name => info.outputPath(name));
    const blocks = page.locator('[data-instance-id]');
    await expect(blocks).toHaveCount(2);
    await blocks.nth(1).click();
    await page.getByRole('button', { name: 'Loop this section', exact: true }).last().click({ position: { x: 3, y: 6 } }); // the grip covers the rest
    const looped = page.getByRole('button', { name: 'Looping this section — click to loop the whole arrangement' });
    await expect(looped).toHaveAttribute('aria-pressed', 'true');
    const round = await listenToBars(page, song, { bars: 4, seconds: 8 });
    // From where the song stood to the section, and round in it.
    const inside = round.slice(round.findIndex(({ bar }) => bar === 3)).map(({ bar, heard }) => `${bar}${heard}`);
    expect(inside.slice(0, 4), 'only the chosen section').toEqual(['3B', '4B', '3B', '4B']);
    await looped.click({ position: { x: 3, y: 6 } });
    await expect(looped).toHaveCount(0);
    expect((await listenToBars(page, song, { bars: 4 })).map(bar => bar.heard)).toEqual(['A', 'A', 'B', 'B']);

    await page.getByTestId('arrangement-save-library').click();
    const name = page.getByTestId('arrangement-library-input');
    await name.fill('Not this one');
    await name.press('Escape');
    await expect(name).toHaveCount(0);
    expect(JSON.stringify(await arrangement(page))).not.toContain('Not this one');
    await page.getByTestId('arrangement-save-library').click();
    await name.fill('Night half');
    await name.press('Enter');
    await expect.poll(async () => JSON.stringify(await arrangement(page))).toContain('Night half');
    await expect(page.getByTestId('arrangement-pane').getByText('Night half').first(), 'it is among the sections to choose from').toBeVisible();
  });

  test('all missing transitions are made by one press, once that was confirmed; the dialog for a transition scene is left without one', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    await arrangeSong(page, name => info.outputPath(name));
    await tool(page, 'set_musical_context', { bpm: 120 }); // none is made above 200
    const service = await accountService(electronApp);
    try {
      await page.getByTestId('arrangement-tab-transitions').click();
      await expect(page.getByTestId('transition-pair')).toHaveCount(2, { timeout: 60_000 });
      // While none is made, all and the missing ones are the same: there is one button.
      const all = page.getByTestId('transitions-generate-all');
      await expect(all).toHaveText('Generate all (2)…');
      await expect(page.getByTestId('transitions-make-missing')).toHaveCount(0);
      await all.click();
      await expect(page.getByTestId('transitions-ask')).toContainText('They use 2 of your account\'s transitions for the day.');
      await page.getByRole('button', { name: 'Not now', exact: true }).click();
      expect(service.transitions, 'nothing was asked for yet').toHaveLength(0);
      await all.click();
      await page.getByTestId('transitions-make-yes').click();
      await expect(page.getByTestId('transitions-count')).toContainText('2 with a transition', { timeout: 90_000 });
      await expect(page.getByTestId('transition-spinner')).toHaveCount(0);
      expect(service.transitions).toHaveLength(2);
      expect(service.refused).toEqual([]);
    } finally {
      await service.close();
    }

    const scenes = async (): Promise<number> => page.getByLabel('Scene name').count();
    const before = await scenes();
    for (const leave of [page.getByTestId('create-transition-modal-cancel-btn'), page.getByRole('button', { name: 'Dismiss transition dialog' })]) {
      await page.getByTestId('create-transition-btn').click();
      await expect(page.getByTestId('create-transition-modal')).toBeVisible();
      await page.getByTestId('create-transition-modal-bars-option-8').click();
      await expect(page.getByTestId('create-transition-modal-length-note')).toContainText('8 bars');
      await leave.click();
      await expect(page.getByTestId('create-transition-modal')).toHaveCount(0);
    }
    expect(await scenes()).toBe(before);
  });

  test('a sample pack is loaded, stopped on the way, said to have failed, tried again and installed', async ({ page, electronApp }, info) => {
    await expect(page.getByTestId('project-binding-modal')).toBeVisible();
    await page.getByRole('button', { name: 'Install sample packs…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Sample packs' }), first = dialog.getByRole('listitem').first();
    await expect(first.getByRole('button', { name: 'Install', exact: true })).toBeVisible({ timeout: 15_000 });
    const title = await first.getByRole('heading').innerText();

    // A small pack in the place of the real one of many gigabytes: its address, its size and its sum.
    const pack = await electronApp.evaluate(({ app }, wanted) => {
      const { ALL_PACKS } = (process as unknown as Main).mainModule.require(`${app.getAppPath()}/../shared/constants/sample-packs.js`);
      return ALL_PACKS.find(one => one.displayName === wanted) ?? null;
    }, title);
    expect(pack, `the pack "${title}"`).toBeTruthy();
    const zip = info.outputPath('pack.zip');
    await new Promise<void>((done, failed) => {
      const archive = archiver('zip'), file = createWriteStream(zip);
      file.on('close', () => done()); archive.on('error', failed);
      archive.pipe(file);
      archive.append(JSON.stringify({ packId: pack!.packId, version: pack!.expectedVersion, fileCount: 1 }), { name: '_pack-version.json' });
      archive.append('a sound', { name: 'sounds/one.txt' });
      void archive.finalize();
    });
    const bytes = readFileSync(zip);
    await electronApp.evaluate(({ app }, { id, body, sum }) => {
      const config = (process as unknown as Main).mainModule.require(`${app.getAppPath()}/../shared/constants/sample-packs.js`).getPackById(id);
      const real = globalThis.fetch, content = Buffer.from(body, 'base64');
      const state = { answer: 'never' as 'never' | 'busy' | 'whole', asked: 0, stopped: 0 };
      Object.assign(config, { sizeBytes: content.length, sha256: sum, installedSizeBytes: content.length });
      Object.assign(globalThis, { loading: state });
      globalThis.fetch = (async (address: string | URL | Request, options?: RequestInit) => {
        if (String(address) !== config.downloadUrl) return real(address, options);
        state.asked++;
        if (state.answer === 'busy') return new Response('', { status: 503 });
        if (state.answer === 'whole') return new Response(content, { headers: { 'content-length': String(content.length) } });
        // The first half comes, and then nothing more.
        return new Response(new ReadableStream({ start(out) {
          out.enqueue(new Uint8Array(content.subarray(0, content.length >> 1)));
          options?.signal?.addEventListener('abort', () => { state.stopped++; out.error(new DOMException('stopped', 'AbortError')); });
        } }), { headers: { 'content-length': String(content.length) } });
      }) as typeof fetch;
    }, { id: pack!.packId, body: bytes.toString('base64'), sum: createHash('sha256').update(bytes).digest('hex') });
    type Loading = { answer: string; asked: number; stopped: number };
    const loading = (app: ElectronApplication, answer?: string): Promise<Loading> => app.evaluate((_electron, next) => {
      const state = (globalThis as unknown as { loading: Loading }).loading;
      if (next) state.answer = next;
      return { ...state };
    }, answer);
    const there = join(appFolder(), 'sample-packs', pack!.installSubdir, '_pack-version.json');

    await first.getByRole('button', { name: 'Install', exact: true }).click();
    await expect(first.getByText(/Downloading\.\.\. [45]\d%/)).toBeVisible();
    await first.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(first.getByRole('button', { name: 'Install', exact: true })).toBeVisible();
    await expect.poll(async () => (await loading(electronApp)).stopped).toBe(1);
    expect(existsSync(there)).toBe(false);

    await loading(electronApp, 'busy');
    await first.getByRole('button', { name: 'Install', exact: true }).click();
    await expect(first.getByRole('alert')).toBeVisible();
    expect(existsSync(there)).toBe(false);

    await loading(electronApp, 'whole');
    await first.getByRole('button', { name: 'Try again', exact: true }).click();
    await expect(first.getByText('Installed', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(first.getByRole('alert')).toHaveCount(0);
    expect(JSON.parse(readFileSync(there, 'utf8'))).toMatchObject({ packId: pack!.packId, version: pack!.expectedVersion });
    expect((await loading(electronApp)).asked).toBe(3);
    await dialog.getByRole('button', { name: 'Dismiss sample packs' }).click();
    await expect(dialog).toBeHidden();
    rmSync(dirname(there), { recursive: true }); // the next run begins without it
  });

  test('the command line is installed and removed by its buttons, and a refusal is said in words', async ({ page, electronApp }) => {
    test.skip(process.platform === 'linux', 'On Linux the command comes with the package');
    // The real one changes the account's own PATH (Windows) or asks for the administrator (macOS).
    await electronApp.evaluate(({ ipcMain }) => {
      const state = { here: false, refuse: true, asked: [] as string[] };
      Object.assign(globalThis, { command: state });
      const answers: Record<string, () => unknown> = {
        'cli:getStatus': () => state.here ? { state: 'installed', location: 'system', installedAt: '/test/sas', version: '1.0.0', wrapperAppPath: '/test', wrapperCliEntry: '/test/sas.js', requiresPathManualAdd: false } : { state: 'not-installed' },
        'cli:install': () => { state.asked.push('install'); if (state.refuse) { state.refuse = false; return { ok: false, error: 'The disk is full.' }; } state.here = true; return { ok: true, location: 'system', installedAt: '/test/sas' }; },
        'cli:uninstall': () => { state.asked.push('uninstall'); state.here = false; return { ok: true, location: 'system', installedAt: '/test/sas' }; },
      };
      for (const [channel, answer] of Object.entries(answers)) { ipcMain.removeHandler(channel); ipcMain.handle(channel, answer); }
    });
    await compose(page, name => name, []);
    await settings(page, 'Developer Tools — sas CLI');
    const install = page.getByRole('button', { name: MAC ? 'Install CLI (admin required)' : 'Install CLI', exact: true });
    await install.click();
    await expect(page.getByText(/^Install did not work\./)).toBeVisible();
    await install.click();
    await expect(page.getByText(/^Install succeeded\./)).toBeVisible();
    await expect(install).toHaveCount(0);
    await page.getByRole('button', { name: 'Uninstall', exact: true }).click();
    await expect(page.getByText('Uninstall succeeded.')).toBeVisible();
    await expect(install).toBeVisible();
    expect(await electronApp.evaluate(() => (globalThis as unknown as { command: { asked: string[] } }).command.asked)).toEqual(['install', 'install', 'uninstall']);
  });

  test('the button for Surge XT asks for it once, shows how far it is, and says what went wrong', async ({ page, electronApp }) => {
    // The real one loads an installer and runs it.
    await electronApp.evaluate(({ BrowserWindow, ipcMain }) => {
      const state = { asked: 0, tell: (_status: object, _message?: string): void => {} };
      Object.assign(globalThis, { surge: state });
      const missing = { installed: false, loadable: false, checking: false, installing: false };
      let now: object = missing;
      state.tell = (status, message) => {
        now = { ...missing, ...status };
        const { webContents } = BrowserWindow.getAllWindows()[0]!;
        webContents.send('surge-status-update', now);
        if (message) webContents.send('surge-install-progress', { message });
      };
      ipcMain.removeAllListeners('install-surge'); ipcMain.removeAllListeners('check-surge-status');
      ipcMain.on('check-surge-status', () => state.tell(now));
      ipcMain.on('install-surge', () => { state.asked++; state.tell({ installing: true }, 'Half of it is here'); });
    });
    await compose(page, name => name, []);
    type Surge = { surge: { asked: number; tell(status: object, message?: string): void } };
    const tell = (status: object): Promise<void> => electronApp.evaluate((_electron, next) => (globalThis as unknown as Surge).surge.tell(next), status);
    await tell({});
    await page.getByTestId('connection-status-pill').click();
    const install = page.getByRole('button', { name: 'Install Surge XT', exact: true });
    await install.click();
    await expect(page.getByText('Half of it is here')).toBeVisible();
    await expect(install, 'not twice').toHaveCount(0);
    await tell({ error: 'The installer was closed.' });
    await expect(page.getByText('Error: The installer was closed.')).toBeVisible();
    await expect(install).toBeVisible();
    await tell({ installed: true, loadable: true, pluginName: 'Surge XT of this test' });
    await expect(page.getByText('Surge XT of this test')).toBeVisible();
    await expect(install).toHaveCount(0);
    expect(await electronApp.evaluate(() => (globalThis as unknown as Surge).surge.asked)).toBe(1);
  });
});
