import { mkdtemp } from 'node:fs/promises';
import * as path from 'node:path';
import { writeFileSync } from 'node:fs';
import { openPanel, project, SYNTH, tracks } from '../flows/studio-page';
import { projectCommand } from '../flows/project-menu';
import { accountService, pitchLevel } from './account-service';
import { arrangeSong } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { readSong, spoiled } from './player-file';
import { allow, panel, tone, tool } from './tones';

/** Every kind of transition made by hand in a song that was worked on first: saved under another name, with a part made anew and all of it frozen. The service refuses what the real one refuses. */

const KINDS = ['drum-fill', 'riser', 'filter-sweep', 'breakdown'] as const;
const WAYS = ['A to B', 'B to C', 'C to D', 'D to A'];
const HERTZ: Record<string, number> = { A: 810, B: 600, C: 720, D: 840 }; // A had 480 before it was made anew
const RATE = 48_000;

test.describe('Every kind of transition, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('after Save As, a part made anew and Freeze: each is made from what is heard now, listened to, and in the exported song', async ({ page, electronApp }, info) => {
    test.setTimeout(240_000);
    await allow(electronApp);
    const song = await arrangeSong(page, (name) => info.outputPath(name), ['A', 'B', 'C', 'D'], 'tool');
    await tool(page, 'set_musical_context', { bpm: 120 });
    const service = await accountService(electronApp);

    const root = await mkdtemp(info.outputPath('copy-'));
    await electronApp.evaluate(({ dialog }, filePath) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath }); }, path.join(root, 'Worked On.sasproject'));
    await projectCommand(page, 'Save As...');
    await expect.poll(async () => (await project(page) as unknown as { path: string }).path).toContain('Worked On');

    // The part of A goes, by its own button, and another one comes.
    await tool(page, 'scene_activate', { sceneId: song.scenes.A });
    await openPanel(page, 'synths');
    const row = page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${song.tracks.A}"]`);
    await row.getByTestId('sdk-delete-button').first().click();
    await page.getByTestId('track-delete-confirm-confirm').click();
    await expect.poll(() => tracks(page)).toEqual([]);
    const file = info.outputPath('A-anew.wav');
    writeFileSync(file, tone(HERTZ.A!, 0.1));
    const { id } = await panel(page, SYNTH, song.scenes.A!, 'createTrack', { name: 'A anew', role: 'pads' }) as { id: string };
    await panel(page, SYNTH, song.scenes.A!, 'setTrackInstrumentSampler', id, { name: 'A anew', zones: [{ samplePath: file, rootKey: 60, minKey: 0, maxKey: 127 }] });
    await panel(page, SYNTH, song.scenes.A!, 'writeMidiClip', id, { notes: Array.from({ length: 8 }, (_, startBeat) => ({ pitch: 60, startBeat, durationBeats: 0.9, velocity: 100 })) });

    const freeze = page.getByTestId('freeze-all-btn');
    await freeze.click();
    await expect(page.getByTestId('freeze-all-count')).toHaveText('4/4', { timeout: 60_000 });

    await page.getByTestId('arrangement-tab-transitions').click();
    // Every scene to every other one: four of them follow each other in the song.
    await expect(page.getByTestId('transition-pair')).toHaveCount(12, { timeout: 60_000 });
    const pairs = { nth: (i: number) => page.locator(`[data-testid="transition-pair"][data-way="${WAYS[i]}"]`) };
    for (const [i, kind] of KINDS.entries()) {
      const pair = pairs.nth(i);
      await pair.getByTestId('transition-kind').selectOption(kind);
      await pair.getByTestId('transition-make').click();
      await expect(pair.getByTestId('transition-made'), `${kind}; the service refused: ${service.refused.join('; ') || 'nothing'}`).toHaveCount(1, { timeout: 60_000 });
      await expect(pair.getByTestId('transition-selected-badge')).toBeVisible();
      await expect(pair.getByTestId('transition-fresh-hint')).toBeVisible();
    }
    await expect(page.getByTestId('transitions-count')).toContainText('4 with a transition');
    await page.screenshot({ path: info.outputPath('transitions.png') });
    expect(service.refused).toEqual([]);
    expect(service.transitions.map(({ request }) => request.type)).toEqual([...KINDS]);

    // What was sent is what is heard now: the end of the one scene and the start of the next, and nothing of the part that went.
    for (const [i, { request, context }] of service.transitions.entries()) {
      const [from, to] = WAYS[i]!.split(' to ') as [string, string];
      const [silence, sound] = request.gapFrames;
      expect(pitchLevel(context, HERTZ[from]!, silence - RATE, silence), `${from} before the gap`).toBeGreaterThan(-60);
      expect(pitchLevel(context, HERTZ[to]!, sound, sound + RATE), `${to} after the gap`).toBeGreaterThan(-60);
      expect(pitchLevel(context, 480, silence - RATE, silence), 'the old part of A').toBeLessThan(pitchLevel(context, HERTZ[from]!, silence - RATE, silence) - 40);
      expect(pitchLevel(context, 480, sound, sound + RATE), 'the old part of A').toBeLessThan(pitchLevel(context, HERTZ[to]!, sound, sound + RATE) - 40);
    }

    // Listened to in its place; the preview of another one ends the first.
    await pairs.nth(0).getByTestId('transition-listen').click();
    await expect.poll(() => pairs.nth(0).locator('audio').evaluate((audio: HTMLAudioElement) => audio.currentTime), { timeout: 15_000 }).toBeGreaterThan(0.2);
    await expect(pairs.nth(0).getByTestId('transition-audition-context')).toContainText('2 bars of A → Drum fill');
    await pairs.nth(3).getByTestId('transition-listen').click();
    await expect.poll(() => pairs.nth(3).locator('audio').evaluate((audio: HTMLAudioElement) => audio.currentTime), { timeout: 15_000 }).toBeGreaterThan(0.2);
    expect(await pairs.nth(0).locator('audio').evaluate((audio: HTMLAudioElement) => audio.paused)).toBe(true);
    await pairs.nth(3).getByTestId('transition-listen').click();

    // Stopped by hand while the service works: nothing is made, and the next one is.
    const letGo = service.hold();
    await pairs.nth(1).getByTestId('transition-regenerate').click();
    await page.getByTestId('transition-cancel').click();
    await expect(page.getByTestId('transition-cancel')).toHaveCount(0, { timeout: 15_000 });
    await expect(pairs.nth(1).getByTestId('transition-made')).toHaveCount(1);
    letGo();
    // A sign-in that has run out is said in words, in its place, and the next try goes through.
    service.answerOnce(401, { detail: 'Not authenticated' });
    await pairs.nth(1).getByTestId('transition-regenerate').click();
    await expect(pairs.nth(1).getByTestId('transition-problem')).toContainText(/sign in/i);
    await pairs.nth(1).getByTestId('transition-regenerate').click();
    await expect(pairs.nth(1).getByTestId('transition-made')).toHaveCount(2, { timeout: 60_000 });
    await expect(pairs.nth(1).getByTestId('transition-problem')).toHaveCount(0);
    // The new one is chosen in the place of the older one, which stays in the list.
    const both = pairs.nth(1).getByTestId('transition-made').getByRole('checkbox');
    await expect(both.first()).not.toBeChecked();
    await expect(both.last()).toBeChecked();
    await expect(pairs.nth(1).getByTestId('transition-selected-badge')).toHaveCount(1);
    await pairs.nth(2).getByTestId('transition-none').click();
    await expect(page.getByTestId('transitions-count')).toContainText('3 with a transition');

    // A scene that changes afterwards marks its two transitions, and one press makes them again.
    await panel(page, SYNTH, song.scenes.D!, 'setTrackVolume', song.tracks.D, 0.4);
    await expect(page.getByTestId('transition-changed')).toHaveCount(2, { timeout: 60_000 });
    const before = service.transitions.length;
    await page.getByTestId('transitions-make-changed').click();
    await expect(page.getByTestId('transitions-ask')).toBeVisible();
    expect(service.transitions.length, 'it asks first').toBe(before);
    await page.getByTestId('transitions-make-yes').click();
    await expect.poll(() => service.transitions.length, { timeout: 60_000 }).toBeGreaterThan(before);
    await expect(page.getByTestId('transition-cancel')).toHaveCount(0, { timeout: 60_000 });
    console.log('MADE AGAIN', service.transitions.slice(before).map(({ request }) => request.type).join(', '));

    // Published by hand from here: whole, with the chosen ones.
    await page.getByTestId('arrangement-publish').click();
    await expect(page.getByTestId('publish-transitions')).toContainText(/three|3/i);
    await page.getByTestId('publish-title').fill('All Kinds');
    await page.getByTestId('publish-start').click();
    await expect(page.getByTestId('publish-link')).toHaveValue(/^https:\/\/music\.test\/s\//, { timeout: 90_000 });
    expect(service.refused).toEqual([]);
    const [sent] = [...service.songs.values()];
    expect([sent!.title, sent!.visibility]).toEqual(['All Kinds', 'unlisted']);
    const file2 = readSong(sent!.bytes);
    expect(spoiled(file2)).toEqual([]);
    const long = Object.entries(file2.manifest.assets).filter(([key, { frames }]) => /^scene-\d+-to-scene-\d+$/.test(key) && frames >= RATE).length;
    expect(long, 'three transitions are in the song').toBe(3);
    await service.close();
  });
});
