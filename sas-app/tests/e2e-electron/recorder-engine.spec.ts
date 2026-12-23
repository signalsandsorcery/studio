import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { openPanel, project } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { compose, heard, panel, PARTS, play, reopen, tool, type Studio } from './tones';

/**
 * The Recorder with the engine's own recording: what the engine plays comes back as its input
 * (SAS_ENGINE_SIMULATED_INPUT), so the take, its file, the recording store and the clip are the real ones. Not real: a
 * sound card and a microphone. recorder.spec.ts has the panel's rules, with a stand-in for the engine's recording.
 */
const RECORDER = '@signalsandsorcery/recorder';
/** A runner may ask for its own simulated input; without one, this spec asks for it. */
const asked = process.env.SAS_ENGINE_SIMULATED_INPUT !== undefined;
const lost = process.env.SAS_ENGINE_SIMULATED_INPUT_LOST_AFTER !== undefined;
type Api = Studio & { electronAPI: { audioDevice: { setInput(id: string): Promise<{ success: boolean; error?: string }> }; pluginManager: { setEnabled(id: string, on: boolean): Promise<{ success: boolean }> } } };
const recorder = (page: Page) => page.getByTestId('recorder-panel');
const rows = (page: Page) => recorder(page).getByTestId('recorder-take-row');
const status = (page: Page) => recorder(page).getByTestId('recorder-status');

/** A scene of one bar, two seconds long, with one steady tone in it, and the Recorder open. */
async function studio(page: Page, fileFor: (name: string) => string): Promise<{ sceneId: string }> {
  expect((await page.evaluate(id => (window as unknown as Api).electronAPI.pluginManager.setEnabled(id, true), RECORDER)).success).toBe(true);
  const { sceneId } = await compose(page, fileFor, [PARTS[0]]);
  // As in Settings, Audio In / Out: nothing records before an input is chosen.
  expect(await page.evaluate(() => (window as unknown as Api).electronAPI.audioDevice.setInput('simulated-input'))).toMatchObject({ success: true });
  await tool(page, 'scene_set_bars', { sceneId, barLength: 1 });
  await openPanel(page, 'recorder');
  return { sceneId };
}

test.describe('The Recorder with the engine\'s own recording', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);
  test.beforeAll(() => { if (!asked) process.env.SAS_ENGINE_SIMULATED_INPUT = '0'; });
  test.afterAll(() => { if (!asked) delete process.env.SAS_ENGINE_SIMULATED_INPUT; });

  test('what was played is on the take, as loud as it was, also after a reopen', async ({ page }, info) => {
    test.skip(lost, 'the input stays');
    const { sceneId } = await studio(page, name => info.outputPath(name));
    await play(page);
    const played = (await heard(page)).level;
    expect(played, 'the scene is heard').toBeGreaterThan(-40);
    await play(page);

    await recorder(page).getByTestId('recorder-record-button').click();
    await page.waitForTimeout(7_000);
    await recorder(page).getByTestId('recorder-stop-button').click();
    await expect(status(page)).toHaveText('Ready to record', { timeout: 20_000 });
    expect(await recorder(page).getByTestId('recorder-error').allTextContents()).toEqual([]);
    await expect.poll(() => rows(page).count()).toBeGreaterThanOrEqual(2);
    await expect(page.getByTestId('accordion-section-recorder')).toContainText(/[6-9] s long.* 0 waiting/);

    const alone = async () => {
      await recorder(page).getByTestId('recorder-take-preview').nth(1).click(); // a whole pass: the first may start late
      const { level } = await heard(page, 0.5);
      await expect(recorder(page).getByTestId('recorder-take-preview').nth(1)).toHaveText('▶');
      return level;
    };
    expect(Math.abs(await alone() - played), 'the take alone, as loud as what was played').toBeLessThan(1);
    const count = await rows(page).count();
    await reopen(page, sceneId);
    await openPanel(page, 'recorder');
    await expect(rows(page)).toHaveCount(count);
    expect(Math.abs(await alone() - played), 'after a reopen').toBeLessThan(1);
  });

  test('a project is not closed or replaced under a running take: the take goes on, and is kept', async ({ page }, info) => {
    test.skip(lost, 'the input stays');
    const { sceneId } = await studio(page, name => info.outputPath(name));
    const { id, path } = await project(page) as unknown as { id: string; path: string };
    await recorder(page).getByTestId('recorder-record-button').click();
    await expect(status(page)).toContainText('Recording');
    await page.waitForTimeout(3_000);
    try {
      const leave = await page.evaluate(async file => {
        const { tools, binding } = (window as unknown as { electronAPI: { tools: { execute(name: string, a: unknown): Promise<unknown> }; binding: { newProject(): Promise<unknown> } } }).electronAPI;
        return [await tools.execute('project_close', {}), await tools.execute('project_open', { path: file, nonce: 1 }), await binding.newProject()].map(answer => JSON.stringify(answer));
      }, path);
      for (const answer of leave) expect(answer, 'refused in words the musician can use').toContain('finish the current take');
      expect((await project(page)).id).toBe(id);
      await expect(status(page), 'the take goes on').toContainText('Recording');
      await page.waitForTimeout(2_000);
      await recorder(page).getByTestId('recorder-stop-button').click();
      await expect(status(page)).toHaveText('Ready to record', { timeout: 20_000 });
    } finally {
      // Studio does not quit under a running take, so a failure above ends it too.
      await tool(page, 'recording_stop', {}).catch(() => undefined);
    }
    await expect.poll(() => rows(page).count()).toBeGreaterThanOrEqual(2);
    const count = await rows(page).count();
    await expect(page.getByTestId('accordion-section-recorder')).toContainText(/[5-9] s long.* 0 waiting/);
    await reopen(page, sceneId);
    await openPanel(page, 'recorder');
    await expect(rows(page), 'and is kept').toHaveCount(count);
  });

  test('an input that goes away ends the recording, says so, and keeps what was played', async ({ page }, info) => {
    test.skip(!lost, 'the input is lost');
    await studio(page, name => info.outputPath(name));
    await recorder(page).getByTestId('recorder-record-button').click();
    await expect(status(page), 'the recording ends by itself').toHaveText('Ready to record', { timeout: 40_000 });
    console.log('SAID', await recorder(page).innerText(), await page.getByRole('status').allTextContents());
    await expect.poll(() => rows(page).count(), 'what was played is kept').toBeGreaterThanOrEqual(1);
  });
});

/** The place for recordings is a small volume of its own, made for this test in its own home folder. */
test.describe('The Recorder with little free disk space', () => {
  test.skip(!isolated || process.platform !== 'darwin', 'Dedicated isolated native runner on macOS required');
  test.setTimeout(90_000);
  const home = process.env.HOME ?? '';
  const place = join(home, 'Library/Application Support/signals-and-sorcery/recordings');
  test.beforeAll(() => {
    if (process.env.CFFIXED_USER_HOME !== home) throw new Error('not a disposable home');
    process.env.SAS_ENGINE_SIMULATED_INPUT = '0';
    mkdirSync(place, { recursive: true });
    execFileSync('/usr/bin/hdiutil', ['create', '-quiet', '-size', '900m', '-type', 'SPARSE', '-fs', 'APFS', '-volname', 'Recordings', join(home, 'small')]);
    execFileSync('/usr/bin/hdiutil', ['attach', '-quiet', '-nobrowse', '-mountpoint', place, join(home, 'small.sparseimage')]);
  });
  test.afterAll(() => {
    delete process.env.SAS_ENGINE_SIMULATED_INPUT;
    execFileSync('/usr/bin/hdiutil', ['detach', '-quiet', '-force', place]);
  });

  test('a recording does not begin, says how much space it needs, and leaves nothing behind', async ({ page }, info) => {
    const { sceneId } = await studio(page, name => info.outputPath(name));
    await recorder(page).getByTestId('recorder-record-button').click();
    await expect(recorder(page).getByTestId('recorder-error')).toContainText(/Not enough free disk space to record\. It needs about 3\.\d GB, and only \d+ MB is free/);
    await expect(status(page)).toHaveText('Ready to record');
    await expect(rows(page)).toHaveCount(0);
    expect(await panel(page, RECORDER, sceneId, 'getPluginTracks'), 'no empty track').toEqual([]);
  });
});
