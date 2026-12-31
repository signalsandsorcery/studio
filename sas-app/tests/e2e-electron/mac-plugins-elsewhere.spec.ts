import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { apiReady, openPanel, project, SYNTH } from '../flows/studio-page';
import { expect, restartApp, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { compose, heard, panel, play, reopen, silent, tool } from './tones';

interface Slot { id: string; type: string; enabled: boolean; format?: string; identifier?: string; stateRef?: string }
interface Track { id: string; name: string; chain: Slot[]; meta: Record<string, Record<string, unknown>> }

const read = (song: string): Track[] => (JSON.parse(readFileSync(join(song, 'project.json'), 'utf8')) as { decks: { scenes: { tracks: Track[] }[] }[] })
  .decks.flatMap(deck => deck.scenes.flatMap(scene => scene.tracks));
const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** What a Mac would have saved: these files of a closed song, with their entries in its manifest. */
function put(song: string, files: Record<string, Buffer>): void {
  const manifest = JSON.parse(readFileSync(join(song, 'manifest.json'), 'utf8')) as { files: Record<string, { sha256: string; size: number }> };
  for (const [name, bytes] of Object.entries(files)) {
    mkdirSync(join(song, name, '..'), { recursive: true });
    writeFileSync(join(song, name), bytes);
    manifest.files[name] = { sha256: digest(bytes), size: bytes.length };
  }
  writeFileSync(join(song, 'manifest.json'), JSON.stringify(manifest));
}

test.describe('A song with macOS Audio Units on another system', () => {
  test.skip(!isolated || process.platform === 'darwin', 'A disposable profile on Windows or Linux is required');
  test.skip(!process.env.SAS_LAB_PLUGIN_ROOT, 'A plug-in host is required: SAS_LAB_PLUGIN_ROOT names a folder for plug-ins, empty is enough');

  test('says plainly that they are for the Mac, plays the rest, and keeps them through edits, saves and a restart', async ({ page, electronApp }, info) => {
    test.setTimeout(170_000);
    const { sceneId, ids: [tone, other] } = await compose(page, name => info.outputPath(name), [['synth', 480, 0.1], ['synth', 300, 0.1]]);
    const { id: hosted } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'Hosted', role: 'pads' }) as { id: string };
    await panel(page, SYNTH, sceneId, 'writeMidiClip', hosted, { notes: [{ pitch: 72, startBeat: 0, durationBeats: 16, velocity: 100 }] });
    const { path } = await project(page) as unknown as { path: string };
    await tool(page, 'project_save', {});

    const states = { instrument: Buffer.from('bplist00 a synth that only a Mac has \0\x01\xff', 'latin1'), effect: Buffer.from('bplist00 a delay that only a Mac has \0\x02\xfe', 'latin1') };
    const ref = (bytes: Buffer): string => `plugin-state/${digest(bytes)}.bin`;
    const effect: Slot = { enabled: true, format: 'au', id: '6b1f2c3d-0a1b-4c2d-8e3f-405162738495', identifier: '61756678-64656c79-6170706c', stateRef: ref(states.effect), type: 'external' };
    const instrument: Slot = { enabled: true, format: 'au', id: '7c2f3d4e-1b2c-4d3e-9f40-516273849506', identifier: '61756d75-646c7320-6170706c', stateRef: ref(states.instrument), type: 'external' };
    let made = false;
    const close = electronApp.close.bind(electronApp);
    electronApp.close = async () => {
      await close();
      if (made) return;
      made = true;
      const doc = JSON.parse(readFileSync(join(path, 'project.json'), 'utf8')) as { decks: { scenes: { tracks: Track[] }[] }[] };
      const track = (id: string): Track => doc.decks.flatMap(deck => deck.scenes.flatMap(scene => scene.tracks)).find(one => one.id === id)!;
      track(hosted).chain = [instrument];
      track(hosted).meta['app.plugins'] = { [instrument.id]: { classId: instrument.identifier, kind: 'instrument', name: 'DLSMusicDevice', pluginId: `au:${instrument.identifier}` } };
      track(tone!).chain.push(effect);
      track(tone!).meta['app.plugins'] = { ...track(tone!).meta['app.plugins'], [effect.id]: { classId: effect.identifier, kind: 'fx', name: 'AUDelay', pluginId: `au:${effect.identifier}` } };
      put(path, { 'project.json': Buffer.from(JSON.stringify(doc)), [ref(states.instrument)]: states.instrument, [ref(states.effect)]: states.effect });
    };
    let { newApp: app, newPage: window } = await restartApp(electronApp);

    /** The two plug-ins as the file has them now, with their settings byte for byte. */
    const kept = (): void => {
      const tracks = read(path);
      expect(tracks.find(({ id }) => id === hosted)!.chain[0]).toEqual(instrument);
      expect(tracks.find(({ id }) => id === tone)!.chain.at(-1)).toEqual(effect);
      for (const bytes of Object.values(states)) expect(readFileSync(join(path, ref(bytes))).equals(bytes), 'the settings, byte for byte').toBe(true);
    };
    const opened = async (): Promise<void> => {
      await apiReady(window);
      if ((await project(window).catch(() => null) as { path?: string } | null)?.path === path) await reopen(window, sceneId);
      else { await tool(window, 'project_open', { path }); await tool(window, 'scene_activate', { sceneId }); }
    };
    const said = async (): Promise<void> => {
      const toast = (name: string) => window.getByRole('status').filter({ hasText: `"${name}" on` });
      for (const [name, on, then] of [['AUDelay', 'synth', 'it is bypassed'], ['DLSMusicDevice', 'Hosted', 'its track is silent']] as const) {
        await expect(toast(name)).toContainText(`"${name}" on "${on}" is a macOS Audio Unit and cannot run on this`);
        await expect(toast(name)).toContainText(then);
        await expect(toast(name)).toContainText('Its settings are kept intact in the project; open it on a Mac to hear it again.');
        await expect(toast(name)).not.toContainText(/Install it|Start Studio again/);
      }
      await openPanel(window, 'synths');
      const notice = (id: string) => window.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${id}"]`).getByTestId('sdk-track-sound-notice');
      await expect(notice(tone!)).toContainText('"AUDelay" is a macOS Audio Unit');
      await expect(notice(tone!)).toContainText('this track is heard without it');
      await expect(notice(hosted)).toContainText('"DLSMusicDevice" is a macOS Audio Unit');
      await expect(notice(hosted)).toContainText('this track is silent');
      await window.screenshot({ path: info.outputPath('said.png') });
    };
    try {
      await opened();
      await said();

      // The words are true.
      await play(window);
      await panel(window, SYNTH, sceneId, 'setTrackSolo', tone, true);
      expect((await heard(window)).level, 'heard without the effect').toBeGreaterThan(-40);
      await panel(window, SYNTH, sceneId, 'setTrackSolo', tone, false);
      await panel(window, SYNTH, sceneId, 'setTrackSolo', hosted, true);
      await silent(window, 'the track without its instrument');
      await panel(window, SYNTH, sceneId, 'setTrackSolo', hosted, false);

      // Work on the song, on the two tracks themselves too.
      await panel(window, SYNTH, sceneId, 'setTrackVolume', tone, 0.5);
      await panel(window, SYNTH, sceneId, 'writeMidiClip', hosted, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 4, velocity: 90 }] });
      await panel(window, SYNTH, sceneId, 'setTrackVolume', other, 0.5);
      await tool(window, 'project_save', {});
      kept();
      ({ newApp: app, newPage: window } = await restartApp(app));
      await opened();
      await said();
      await tool(window, 'project_save', {});
      kept();
    } finally {
      await app.close();
    }
  });
});
