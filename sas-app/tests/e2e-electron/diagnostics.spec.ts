import { execFileSync } from 'node:child_process';
import { appendFileSync, readdirSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { inAppPreviewLimitations, PREVIEW_SETTINGS_SECTION } from '../../src/shared/preview/preview-limitations';
import { project, SYNTH } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { diagLogRoot } from '../../src/main/services/diagnostics/diag-common';
import { appFolder } from './this-computer';
import { isolated } from './isolated-profile';
import { standIn, standInInput } from './stand-in-input';
import { compose, panel, PARTS, tool, type Studio } from './tones';

/** Settings, Diagnostics: the bundle a musician hands over holds what the engine did, and none of their names unless they say so. */
test.describe('Diagnostics in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  const NAMES = ['Zanzibarlied', 'Quittenscene', 'Mirabellenspur', 'Holunderdatei', 'Lindenwort'];

  test('the bundle holds each call of a verbose hour and no name or folder; with the tick it holds them', async ({ page, electronApp }, info) => {
    test.skip(process.platform !== 'darwin' && process.env.SAS_CORE_LAB === '1', 'An engine built for tests keeps its logs in its own folder here');
    test.setTimeout(100_000);
    page.setDefaultTimeout(10_000);
    const [song, scene, track, file, words] = NAMES as [string, string, string, string, string];
    const save = async (page: Page, name: string): Promise<{ all: string; files: string[] }> => {
      const path = info.outputPath(name);
      await electronApp.evaluate(({ dialog, shell }, filePath) => {
        dialog.showSaveDialog = (async () => ({ canceled: false, filePath })) as typeof dialog.showSaveDialog;
        shell.showItemInFolder = () => undefined;
      }, path);
      await page.getByTestId('settings-diagnostics-save').click();
      await expect(page.getByTestId('settings-diagnostics-note')).toContainText(path);
      expect(statSync(path).mode & 0o077, 'nobody else on this computer may read it').toBe(0);
      const files = execFileSync('/usr/bin/unzip', ['-Z1', path], { encoding: 'utf8' }).trim().split('\n');
      return { files, all: files.join('\n') + execFileSync('/usr/bin/unzip', ['-p', path], { encoding: 'utf8', maxBuffer: 1 << 28 }) };
    };

    const { sceneId, ids } = await compose(page, name => info.outputPath(`${file}-${name}.wav`), [PARTS[0]]);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByText('Diagnostics', { exact: true }).click();
    await page.getByTestId('settings-diagnostics-verbose').click();
    await expect(page.getByTestId('settings-diagnostics-help')).toContainText('Until');
    await tool(page, 'scene_rename', { sceneId, newName: scene });
    await tool(page, 'dsl_track_rename', { trackId: ids[0], name: track });
    await panel(page, SYNTH, sceneId, 'setSceneData', sceneId, `track:${ids[0]}:prompt`, words);
    // A sound that is not there: the engine's complaint names the file.
    await panel(page, SYNTH, sceneId, 'setTrackInstrumentSampler', ids[0], { name: file, zones: [{ samplePath: info.outputPath(`${file}-gone.wav`), rootKey: 60, minKey: 0, maxKey: 127 }] }).catch(() => undefined);
    const { path } = await project(page) as unknown as { path: string };
    await tool(page, 'project_export', { outputPath: info.outputPath(`${song}.sasproject`) }).catch(() => undefined);

    // The engine writes no name of its own accord. What a plug-in says goes into the log as it is, so one that names the
    // song and its folder stands in here.
    const logs = join(diagLogRoot(process.env.HOME!, process.platform, appFolder()), 'host');
    appendFileSync(join(logs, readdirSync(logs).find(name => name.endsWith('.log'))!),
      `${JSON.stringify({ level: 'warn', area: 'plugin', comp: 'host', msg: 'plugin.stderr', fields: { text: `cannot save ${song}` } })}\n${JSON.stringify({ msg: 'x', fields: { at: path } })}\ntorn ${track}\n`);

    const plain = await save(page, 'plain.zip');
    const told = (all: string) => [...NAMES, info.outputPath(''), path, userInfo().homedir, process.env.HOME!].filter(word => all.includes(word));
    expect(plain.files.filter(name => name.startsWith('core/')).length).toBeGreaterThan(0);
    expect(plain.all, 'each call is there').toMatch(/scene\.rename|intent\./);
    expect.soft(told(plain.all), 'names and folders').toEqual([]);

    await page.getByTestId('settings-diagnostics-include-names').check();
    const named = await save(page, 'named.zip');
    expect(named.files).toContain('names.json');
    const table = JSON.parse(execFileSync('/usr/bin/unzip', ['-p', info.outputPath('named.zip'), 'names.json'], { encoding: 'utf8' })) as Record<string, string>;
    expect(Object.values(table), 'what a scrambled word was').toEqual([(await project(page) as unknown as { name: string }).name]);
    expect(told(named.all)).toEqual(expect.arrayContaining([song, track, path, process.env.HOME!]));
    await expect(page.getByTestId('settings-diagnostics-include-names'), 'the tick is for one bundle').not.toBeChecked();
  });

  test('what Settings says this preview does not do yet, it does not do', async ({ page }) => {
    await compose(page, name => name, []);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByText(PREVIEW_SETTINGS_SECTION, { exact: true }).click();
    const listed = inAppPreviewLimitations();
    for (const item of listed) await expect(page.getByTestId(`preview-limitation-${item.id}`)).toContainText((item.now ?? item).text);
    // Recording is there by now, all but the parts that its own words name.
    const did: string[] = [];
    for (const { id, tools } of listed) for (const name of id === 'recording' ? [] : tools) {
      const { result, error } = await page.evaluate(tool => (window as unknown as Studio).electronAPI.tools.execute(tool, {}), name);
      if (result?.success) did.push(name);
      expect(result?.message ?? '', `${name} says what it is about`).toMatch(/Ableton|cloud|sweep|output/);
    }
    expect(did).toEqual([]);
  });

  test('the settings page closes the input that it opened for its level, and leaves one that a command opened', async ({ page, electronApp }, info) => {
    await standInInput(electronApp, info.outputPath('store'));
    await page.reload(); // the page reads the chosen input when it starts
    await compose(page, name => name, []);
    const counted = async () => { const { opened, closed } = await standIn(electronApp); return { opened, closed }; };
    const line = page.getByTestId('audio-routing-input-open');
    const settings = async () => {
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await page.getByText('Audio In / Out', { exact: true }).click();
      await expect(line).toHaveText('Your input is open while its level is shown here. Nothing is recorded.');
    };
    await settings();
    await expect.poll(counted).toEqual({ opened: ['audio.startInputMonitoring'], closed: 0 });
    await page.waitForTimeout(3_000);
    expect(await counted(), 'it stays open while its level is shown').toEqual({ opened: ['audio.startInputMonitoring'], closed: 0 });
    await page.keyboard.press('Escape');
    await expect(line).toHaveCount(0);
    await expect.poll(counted, { timeout: 5_000 }).toEqual({ opened: ['audio.startInputMonitoring'], closed: 1 });

    await tool(page, 'input_monitoring_start', { deviceId: 'stand-in' });
    await settings();
    await page.keyboard.press('Escape');
    await expect(line).toHaveCount(0);
    await page.waitForTimeout(4_000);
    expect((await counted()).closed, 'the command opened it, so the page does not close it').toBe(1);
    await tool(page, 'input_monitoring_stop', {});
    expect((await counted()).closed).toBe(2);
  });

  test('only the level meter opens the input before Calibrate is pressed; the buffer size says that it is not there yet', async ({ page, electronApp }, info) => {
    await standInInput(electronApp, info.outputPath('store'));
    await compose(page, name => name, []);
    expect((await standIn(electronApp)).opened, 'with a song open nobody has asked for the input').toEqual([]);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByText('Audio In / Out', { exact: true }).click();
    const calibrate = page.getByTestId('audio-routing-calibrate-button'), size = page.getByTestId('audio-routing-buffer-select');
    await page.getByTestId('audio-routing-input-select').selectOption('stand-in');
    await expect(calibrate).toBeEnabled();
    await expect(page.getByTestId('audio-routing-calibrate-about')).toHaveText(/^Calibrate plays three short clicks on the speakers/);
    await expect(page.getByTestId('audio-routing-latency-display')).toHaveText('Latency: uncalibrated');
    await expect(size, 'it is shown, not chosen').toBeDisabled();
    const { audio } = await tool(page, 'system_get_health', {}) as unknown as { audio: { bufferSizeSamples: number } };
    expect(audio.bufferSizeSamples).toBeGreaterThan(0);
    await expect(size, 'the size the engine plays with').toHaveText(`${audio.bufferSizeSamples} samples`);
    await expect(page.getByTestId('audio-routing-buffer-section')).toContainText('The buffer size cannot be changed in this preview yet.');
    const looked = await standIn(electronApp);
    expect(looked).toMatchObject({ calls: [], sessions: [] });
    expect([...new Set(looked.opened)], 'the page shows the level, and measures nothing by itself').toEqual(['audio.startInputMonitoring']);

    await calibrate.click();
    await expect(page.getByTestId('audio-routing-calibrate-result')).toHaveText('There is no output to play the clicks on. Choose an output device first. The earlier value stays in use.');
    expect((await standIn(electronApp)).opened.filter(what => what === 'audio.probeInputOnset')).toHaveLength(1);
    await expect(page.getByTestId('audio-routing-latency-display')).toHaveText('Latency: uncalibrated');
  });
});
