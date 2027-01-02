import { execFile } from 'node:child_process';
import { copyFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Page } from '@playwright/test';
import { partsHeard } from '../e2e-web/helpers/song-by-ear';
import { accountService } from './account-service';
import { arrangeSong } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { readSong, spoiled } from './player-file';
import { allow, readWav, settled, tool } from './tones';

/**
 * How a song begins and ends: a fade, or an intro and an outro that were made by hand in Intros & Outros. The song file is
 * the judge, and the player that listeners have, where E2E_MINSTREL is the path of its command (see song-to-player).
 * SAS_KEEP_SONG is a folder that the songs are copied to, to play them on a phone.
 */

const PLAYER = process.env.E2E_MINSTREL;
const RATE = 48_000, BAR = 2 * RATE; // frames at 120 BPM
/** The tones of the three scenes, and the one that the test's own service makes everything of. */
const TONES = { A: 480, B: 600, C: 720, made: 10 * 240 / Math.PI };

type Ends = { directedTransitions: { from: { kind: string; sceneId?: string }; to: { kind: string; sceneId?: string }; asset: string; authoredKind: string }[] };

/** Exports the song and answers how many frames its entrances and exits have, by the scene's name. */
async function exported(page: Page, folder: string, name: string): Promise<{ path: string; features: string[]; frames: Record<string, number> }> {
  const { sasplay } = await settled(page, 'arrangement_export', { path: folder, name, outputs: ['sasplay'] }) as { sasplay: { path: string } };
  if (process.env.SAS_KEEP_SONG) copyFileSync(sasplay.path, join(process.env.SAS_KEEP_SONG, `${name}.sasplay`));
  const song = readSong(readFileSync(sasplay.path));
  expect(spoiled(song)).toEqual([]);
  const { song: { scenes }, assets, requiredFeatures, directedTransitions } = song.manifest as typeof song.manifest & Ends;
  const ends = directedTransitions.filter(({ authoredKind }) => authoredKind !== 'crossfade');
  return {
    path: sasplay.path, features: requiredFeatures,
    frames: Object.fromEntries(ends.map(({ from, to, asset, authoredKind }) => [`${authoredKind} ${scenes[(from.sceneId ?? to.sceneId)!]!.displayName}`, assets[asset]!.frames])),
  };
}

test.describe('The beginning and the end of a song, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('fades ask for nothing; an intro and an outro made by hand are in the song file and are heard in the player', async ({ page, electronApp }, info) => {
    test.setTimeout(240_000);
    await allow(electronApp);
    await arrangeSong(page, name => info.outputPath(name), ['A', 'B', 'C'], 'tool');
    await tool(page, 'set_musical_context', { bpm: 120 });
    const service = await accountService(electronApp);

    const plain = await exported(page, info.outputDir, 'Faded');
    expect(plain.features).not.toContain('generated-entrances-v1');
    expect(Object.keys(plain.frames).sort()).toEqual(['entrance A', 'entrance B', 'entrance C', 'exit A', 'exit B', 'exit C']);
    expect(Math.max(...Object.values(plain.frames)), 'no bar was added to it').toBeLessThan(BAR);

    await page.getByTestId('arrangement-tab-transitions').click();
    for (const way of ['A to B', 'B to C']) {
      const pair = page.locator(`[data-testid="transition-pair"][data-way="${way}"]`);
      await pair.getByTestId('transition-make').click();
      await expect(pair.getByTestId('transition-made'), service.refused.join('; ')).toHaveCount(1, { timeout: 60_000 });
    }
    const between = service.transitions.length;
    expect(between).toBe(2);
    const count = page.getByTestId('transitions-ends-count');
    await expect(count).toContainText('6 ways · Fade in / Fade out (default)');
    await page.getByTestId('transitions-ends-toggle').click();
    const ends = page.getByTestId('transition-end-pair');
    await expect(ends.getByTestId('transition-fade-selected')).toHaveCount(6);

    for (const [label, scene, kind, gap] of [['Fade in (default)', 'A', 'Inpaint intro', 2], ['Fade out (default)', 'C', 'Inpaint outro', 4]] as const) {
      const row = ends.filter({ has: page.locator('option', { hasText: label }) }).filter({ hasText: label.startsWith('Fade in') ? `→ ${scene}` : `${scene} →` });
      await expect(row).toHaveCount(1);
      await row.getByTestId('transition-kind').selectOption({ label: kind });
      await row.getByTestId('transition-make').click();
      await expect(row.getByTestId('transition-made'), service.refused.join('; ')).toHaveCount(1, { timeout: 60_000 });
      expect(service.transitions.at(-1)!.request).toMatchObject({ type: 'inpaint', bars: { gap } });
    }
    expect(service.refused).toEqual([]);
    expect(service.transitions).toHaveLength(between + 2);
    await expect(count).toContainText('6 ways · 2 AI, 4 Fade in/out');

    const song = await exported(page, info.outputDir, 'Intro and Outro');
    expect(song.features).toContain('generated-entrances-v1');
    expect(song.frames['entrance A'], 'two bars of an intro').toBeGreaterThanOrEqual(2 * BAR);
    expect(song.frames['exit C'], 'four bars of an outro').toBeGreaterThanOrEqual(4 * BAR);
    for (const other of ['entrance B', 'entrance C', 'exit A', 'exit B']) expect(song.frames[other], `${other} is a fade still`).toBeLessThan(BAR);
    await expect(page.getByTestId('transition-problem')).toHaveCount(0);

    // A second transition for one way, shorter: both are chosen and both are in the song, one beside the other.
    const way = page.locator('[data-testid="transition-pair"][data-way="A to B"]');
    await way.getByLabel(/^Length of the transition/).selectOption('1');
    await way.getByTestId('transition-make').click();
    await expect(way.getByTestId('transition-made'), service.refused.join('; ')).toHaveCount(2, { timeout: 60_000 });
    await expect(way.getByTestId('transition-several')).toContainText('2 selected');
    const several = await exported(page, info.outputDir, 'Several');
    expect(several.frames, 'the beginning and the end are as they were').toEqual(song.frames);
    const { manifest } = readSong(readFileSync(several.path));
    const ways = (manifest as unknown as { edits: { treatments: { from: { sceneId?: string }; to: { sceneId?: string }; overlapAsset: string; alternateOverlapAssets?: string[] }[] } }).edits.treatments
      .filter(({ from, to, overlapAsset }) => from.sceneId && to.sceneId && manifest.assets[overlapAsset]!.frames >= BAR);
    expect(ways.map(({ overlapAsset, alternateOverlapAssets = [] }) => [overlapAsset, ...alternateOverlapAssets].map(asset => Math.round(manifest.assets[asset]!.frames / BAR))).sort((a, b) => b.length - a.length))
      .toEqual([[4, 1], [4]]);
    await service.close();

    if (!PLAYER) {
      info.annotations.push({ type: 'not heard', description: 'E2E_MINSTREL names no player' });
      return;
    }
    const wav = info.outputPath('heard.wav');
    await promisify(execFile)(PLAYER, ['--offline-wav', song.path, wav]);
    await info.attach('heard', { path: wav, contentType: 'audio/wav' });
    const heard = partsHeard(readWav(wav).left, TONES).map(({ name }) => name).filter(name => name !== 'silence');
    expect(heard).toEqual(['made', 'A', 'made', 'B', 'made', 'C', 'made']);
  });
});
