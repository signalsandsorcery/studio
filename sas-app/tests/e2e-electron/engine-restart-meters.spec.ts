import { execFileSync } from 'node:child_process';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { project, SYNTH } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { compose, master, panel, PARTS } from './tones';

/** The engine of this profile, found by the port only it listens on. */
const enginePid = (): number => {
  try { return Number(execFileSync('/usr/sbin/lsof', ['-nPt', `-iTCP:${process.env.SAS_AUDIO_ENGINE_PORT}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).trim()); } catch { return 0; }
};
/** Whether the arrangement's meters tell a level of the track within the time. */
const metered = (page: Page, track: string, ms: number) => page.evaluate(([id, time]) => new Promise<boolean>((resolve) => {
  const end = (seen: boolean) => { clearTimeout(timer); off(); resolve(seen); };
  const timer = setTimeout(() => end(false), time as number);
  const off = (window as any).electronAPI.arrangement.on('engine:arrangementLevels', ({ tracks }: { tracks: Record<string, { peakDb: number }> }) => {
    if (Object.entries(tracks).some(([key, meter]) => key.endsWith(`|${id}`) && meter.peakDb > -60)) end(true);
  });
}), [track, ms] as const);

test.describe('The audio engine is ended by force', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('with the arrange editor open: the song is there again, plays, and its meters move', async ({ page }, info) => {
    test.setTimeout(120_000);
    const { sceneId, ids: [track] } = await compose(page, (name) => info.outputPath(name), [PARTS[0]]);
    // Short notes: the engine tells the track meters only when a level changes, and one long tone never does.
    await panel(page, SYNTH, sceneId, 'writeMidiClip', track, { notes: Array.from({ length: 16 }, (_, startBeat) => ({ pitch: 60, startBeat, durationBeats: 0.5, velocity: 100 })) });
    for (const { id } of (await project(page)).scenes) if (id !== sceneId) {
      expect(await page.evaluate((blank) => (window as any).electronAPI.projectBinding.deleteScene(blank), id)).toMatchObject({ success: true });
    }
    await page.getByRole('button', { name: 'Show arranger' }).click();
    await page.getByTestId('arrangement-start').click();
    await expect(page.getByTestId('arrangement-mode')).toHaveText('Arranging');
    const play = page.getByTestId('arrangement-play');
    await expect(play).toBeEnabled();
    await play.click();
    await expect(play).toHaveText('Stop');
    expect(await metered(page, track, 10_000), 'the meters before').toBe(true);

    const pid = enginePid();
    expect(pid).toBeGreaterThan(1);
    process.kill(pid, 'SIGKILL');
    await expect(page.getByText('Press Play to continue.')).toBeVisible({ timeout: 40_000 });
    expect(enginePid()).not.toBe(pid);
    await expect(page.getByTestId('arrangement-mode')).toHaveText('Arranging');
    await expect(play).toHaveText('Play');
    await play.click();
    await expect(play).toHaveText('Stop');
    await expect.poll(() => master(page), { timeout: 10_000, intervals: [20] }).toBeGreaterThan(-60);
    expect(await metered(page, track, 10_000), 'the meters after').toBe(true);
  });
});
