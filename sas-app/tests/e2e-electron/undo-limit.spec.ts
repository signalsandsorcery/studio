import { SYNTH } from '../flows/studio-page';
import { compose, panel, PARTS, reopen } from './tones';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';

/** The history keeps at least a song's last 1,000 steps. The oldest go first, and the button says so when it has none left. */
test.describe('More steps than the history keeps', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('after a reopen at least the last thousand edits can be taken back, one by one, and the Undo button says where the others are', async ({ page }, info) => {
    const { sceneId, ids } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const undo = page.getByRole('button', { name: /^Undo/ }).first(), redo = page.getByRole('button', { name: /^Redo/ }).first();
    await expect(redo).toHaveAttribute('title', 'Nothing to redo.');
    await expect(undo).toHaveAttribute('title', /^Undo \(/);
    /** Edit n puts the one note on its own pitch and beat, so the note tells which edit the song is at. */
    await page.evaluate(async ([plugin, scene, track]) => {
      const { invoke } = (window as unknown as { electronAPI: { pluginHost: { invoke(plugin: string, method: string, args: unknown[], scene: string): Promise<unknown> } } }).electronAPI.pluginHost;
      for (let n = 1; n <= 2500; n++) {
        await invoke(plugin!, 'writeMidiClip', [track, { notes: [{ pitch: 20 + n % 80, startBeat: Math.floor(n / 80) * 0.125, durationBeats: 1, velocity: 90 }] }], scene!);
      }
    }, [SYNTH, sceneId, ids[0]!] as const);
    const at = async () => {
      const { clips } = await panel(page, SYNTH, sceneId, 'readMidiNotes', ids[0]) as { clips: { notes: { pitch: number; startBeat: number }[] }[] };
      const [note] = clips[0]!.notes;
      return Math.round(note!.startBeat / 0.125) * 80 + note!.pitch - 20;
    };
    expect(await at()).toBe(2500);
    await reopen(page, sceneId);
    expect(await at()).toBe(2500);
    const back = await page.evaluate(async () => {
      const { undo } = (window as unknown as { electronAPI: { undo: { undo(): Promise<{ ok: boolean }> } } }).electronAPI;
      let steps = 0;
      while (steps < 4000 && (await undo.undo()).ok) steps++;
      return steps;
    });
    expect(back).toBeGreaterThanOrEqual(1000);
    const oldest = await at();
    expect(oldest, 'the newest ones, none left out').toBe(2500 - back);
    expect(oldest, 'and the oldest are gone').toBeGreaterThan(0);
    await expect(undo).toBeDisabled();
    await expect(undo).toHaveAttribute('title', 'Nothing to undo. The older steps are no longer kept.');
    await redo.click();
    await expect.poll(at).toBe(oldest + 1);
    await expect(undo).toHaveAttribute('title', /^Undo \(/);
  });
});
