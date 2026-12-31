import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { apiReady, openPanel, project, SYNTH } from '../flows/studio-page';
import { engine } from './engine-call';
import { expect, restartApp, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { compose, heard, panel, play, silent, tool } from './tones';

/**
 * A song that a Mac made with Audio Units, opened where there are none. It says so once, in words that ask for nothing
 * that cannot be done here; what can be heard is heard; and the slots with their settings are in the file as before,
 * also after a change, a save, Save As and a restart.
 */

type Slot = { id: string; type: string; format?: string; stateRef?: string };
type Song = { decks: { scenes: { tracks: { id: string; name: string; chain: Slot[]; levelDb: number; meta: Record<string, Record<string, unknown>> }[] }[] }[] };
type Manifest = { files: Record<string, { sha256: string; size: number }> };
const read = <T>(path: string, name: string): T => JSON.parse(readFileSync(join(path, name), 'utf8')) as T;
const tracksIn = (path: string) => read<Song>(path, 'project.json').decks.flatMap(({ scenes }) => scenes).flatMap(({ tracks }) => tracks);
const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** Writes Audio Units with settings of their own into a closed song, as a Mac would have saved them. */
function withAudioUnits(path: string, wanted: { track: string; identifier: string; name: string; first?: boolean }[]): Record<string, Buffer> {
  const song = read<Song>(path, 'project.json');
  const manifest = read<Manifest>(path, 'manifest.json');
  const states: Record<string, Buffer> = {};
  const put = (name: string, bytes: Buffer): void => {
    writeFileSync(join(path, name), bytes);
    manifest.files[name] = { sha256: sha(bytes), size: bytes.length };
  };
  mkdirSync(join(path, 'plugin-state'), { recursive: true });
  for (const { track, identifier, name, first } of wanted) {
    const state = Buffer.concat([Buffer.from(`bplist00 the settings of ${identifier}`), Buffer.from([0, 1, 0xff])]);
    const stateRef = `plugin-state/${sha(state)}.bin`;
    put(stateRef, states[stateRef] = state);
    const { chain, meta } = song.decks.flatMap(({ scenes }) => scenes).flatMap(({ tracks }) => tracks).find(({ id }) => id === track)!;
    const slot = { dry: 0.25, enabled: true, format: 'au', id: randomUUID(), identifier, stateRef, type: 'external', wet: 0.75 };
    meta['app.plugins'] = { ...meta['app.plugins'], [slot.id]: { classId: identifier, kind: first ? 'instrument' : 'fx', name, pluginId: `au:${identifier}` } };
    if (first) chain.unshift(slot); else chain.push(slot);
  }
  put('project.json', Buffer.from(`${JSON.stringify(song, null, 2)}\n`));
  writeFileSync(join(path, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return states;
}

const saveAs = async (page: Page, app: ElectronApplication, to: string): Promise<void> => {
  await app.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }); }, to);
  const { id } = await project(page) as unknown as { id: string };
  expect(await page.evaluate((from) => (window as unknown as { electronAPI: { binding: { saveProjectAs(id: string): Promise<{ success: boolean }> } } })
    .electronAPI.binding.saveProjectAs(from), id)).toMatchObject({ success: true });
};

test.describe('A song with Audio Units on a computer that is not a Mac', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.skip(process.platform === 'darwin', 'A Mac has Audio Units');
  // Without a plug-in host the engine says nothing of a slot; and a lab engine looks in this folder only, never in the computer's.
  test.skip(process.env.SAS_CORE_LAB !== '1' || !process.env.SAS_LAB_PLUGIN_ROOT, 'A lab engine with a plug-in folder of its own is required');

  test('says what they are and what is not heard, and keeps them through a change, a save, Save As and a restart', async ({ page, electronApp }, info) => {
    test.setTimeout(150_000);
    const { sceneId, ids: [tone] } = await compose(page, (name) => info.outputPath(name), [['synth', 480, 0.1]]);
    const { id: hosted } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'Hosted', role: 'pads' }) as { id: string };
    await panel(page, SYNTH, sceneId, 'writeMidiClip', hosted, { notes: [{ pitch: 72, startBeat: 0, durationBeats: 16, velocity: 100 }] });
    const song = info.outputPath('Song.sasproject');
    await saveAs(page, electronApp, song);
    await tool(page, 'project_close', {});
    const states = withAudioUnits(song, [
      { track: tone!, identifier: 'aufx:gain:SASL', name: 'AUDelay' },
      { track: hosted, identifier: 'aumu:keys:SASL', name: 'DLSMusicDevice', first: true },
    ]);
    const chains = (path: string) => Object.fromEntries(tracksIn(path).map(({ id, chain }) => [id, chain]));
    const before = chains(song);
    const kept = (path: string, when: string): void => {
      expect(chains(path), `the chains ${when}`).toEqual(before);
      const { files } = read<Manifest>(path, 'manifest.json');
      for (const [name, state] of Object.entries(states)) {
        expect(files[name], `${name} ${when}`).toEqual({ sha256: sha(state), size: state.length });
        expect(readFileSync(join(path, name)).equals(state), `${name} ${when}`).toBe(true);
      }
    };

    await engine('plugin.scan', { rescan: true });
    await tool(page, 'project_open', { path: song });
    await tool(page, 'scene_activate', { sceneId });
    const notices = page.getByRole('status').filter({ hasText: 'is a macOS Audio Unit and cannot run on' });
    const bypassed = notices.filter({ hasText: 'it is bypassed' }).first();
    await expect(bypassed).toContainText('"AUDelay" on "synth"');
    await expect(bypassed).toContainText('Its settings are kept intact in the project; open it on a Mac to hear it again.');
    await expect(notices.filter({ hasText: 'its track is silent' }).first()).toContainText('"DLSMusicDevice" on "Hosted"');
    await expect(page.getByText('Install it and start Studio again')).toHaveCount(0);
    expect(await tool(page, 'project_get_status', { nonce: Math.random() })).toMatchObject({ readOnly: false });
    await page.screenshot({ path: info.outputPath('opened.png') });

    await openPanel(page, 'synths');
    const row = (id: string) => page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${id}"]`).getByTestId('sdk-track-sound-notice');
    await expect(row(tone!)).toContainText('this track is heard without it');
    await expect(row(hosted)).toContainText('this track is silent');
    await page.screenshot({ path: info.outputPath('panel.png') });

    await play(page);
    await panel(page, SYNTH, sceneId, 'setTrackSolo', tone, true);
    expect((await heard(page)).level, 'heard without its effect').toBeGreaterThan(-40);
    await panel(page, SYNTH, sceneId, 'setTrackSolo', tone, false);
    await panel(page, SYNTH, sceneId, 'setTrackSolo', hosted, true);
    await silent(page, 'the track without its instrument');
    await panel(page, SYNTH, sceneId, 'setTrackSolo', hosted, false);

    await panel(page, SYNTH, sceneId, 'setTrackName', tone, 'Changed here');
    await tool(page, 'project_save', {});
    const copy = info.outputPath('Copy.sasproject');
    await saveAs(page, electronApp, copy);
    await tool(page, 'project_close', {});
    for (const [path, when] of [[song, 'after a save'], [copy, 'after Save As']] as const) {
      expect(tracksIn(path).find(({ id }) => id === tone)!.name, `the change is there ${when}`).toBe('Changed here');
      kept(path, when);
    }
    const { newApp, newPage } = await restartApp(electronApp);
    try {
      await apiReady(newPage);
      await tool(newPage, 'project_open', { path: copy });
      await tool(newPage, 'scene_activate', { sceneId });
      await expect(newPage.getByRole('status').filter({ hasText: '"AUDelay" on' }).first()).toContainText('is a macOS Audio Unit and cannot run on');
      await panel(newPage, SYNTH, sceneId, 'setTrackVolume', tone, 0.5);
      await tool(newPage, 'project_save', {});
      kept(copy, 'after a restart, a change and a save');
    } finally {
      await newApp.close();
    }
  });
});
