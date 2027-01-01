/** Publish… in the Arranger on Desktop: what arrives at the music site, the list, Take down, and a window that is loaded again. Both services are this test's own. */
import type { Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { serializePublishedSceneGlyphRecipe, type CompiledLabGlyph, type PublishedSceneGlyphRecipe } from '../../src/shared/glyphs/glyph-compiler';
import { accountService } from './account-service';
import { arrangeSong } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { readSong, spoiled } from './player-file';
import { allow, settled, tool } from './tones';

const BAR = 96_000; // frames at 120 BPM

/** The Glyphs that a song was sent with are those of its scenes' cards, and none is empty. */
async function expectGlyphs(page: Page, header: string | undefined, names: string[]): Promise<void> {
  const sent = JSON.parse(decodeURIComponent(header ?? '[]')) as PublishedSceneGlyphRecipe[];
  const shown = await page.evaluate(() => (window as unknown as { electronAPI: { scene: { getGlyphs(): Promise<Record<string, CompiledLabGlyph>> } } }).electronAPI.scene.getGlyphs());
  expect(sent.map(({ name }) => name)).toEqual(names);
  for (const one of sent) {
    expect(one.tracks.length, `${one.name} has its layer`).toBeGreaterThan(0);
    expect(one).toEqual(serializePublishedSceneGlyphRecipe(shown[one.id]!));
  }
}

async function publish(page: Page, title: string): Promise<void> {
  await page.getByTestId('arrangement-publish').click();
  await page.getByTestId('publish-title').fill(title);
  await page.getByTestId('publish-start').click();
}

test.describe('Publishing the arrangement, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('song-publish: the song arrives whole with its transition, keeps its link, belongs to its account, and is taken down', async ({ page, electronApp }, info) => {
    test.setTimeout(180_000);
    await allow(electronApp);
    await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'tool');
    await tool(page, 'set_musical_context', { bpm: 120 });
    const service = await accountService(electronApp);
    await settled(page, 'generate_transition_options', { from: 'A', to: 'B' });

    await page.getByTestId('arrangement-publish').click();
    await expect(page.getByTestId('publish-transitions')).toContainText('One transition goes with the song.');
    await expect(page.getByTestId('publish-link-only')).toBeChecked();
    await page.getByTestId('publish-title').fill('Night Drive');
    await page.getByTestId('publish-start').click();
    await expect(page.getByTestId('publish-link')).toHaveValue(/^https:\/\/music\.test\/s\/[0-9a-f]{16}$/, { timeout: 90_000 });
    await expect(page.getByTestId('publish-state')).toHaveText('It plays now.');

    const [[id, sent], ...more] = [...service.songs];
    expect([more, sent!.title, sent!.visibility]).toEqual([[], 'Night Drive', 'unlisted']);
    await expectGlyphs(page, sent!.glyphs, ['A', 'B']);
    const bytes = sent!.bytes;
    const song = readSong(bytes);
    expect(spoiled(song)).toEqual([]);
    // A scene that the arrangement plays twice has a number the second time.
    expect([...new Set(Object.values(song.manifest.song.scenes).map(({ displayName }) => displayName.replace(/ \(\d\)$/, '')))].sort()).toEqual(['A', 'B']);
    expect(Object.entries(song.manifest.assets).filter(([key, { frames }]) => /^scene-\d+-to-scene-\d+$/.test(key) && frames >= BAR)).toHaveLength(1);
    const { sasplay } = await settled(page, 'arrangement_export', { path: info.outputDir, name: 'Night Drive', outputs: ['sasplay'] }) as { sasplay: { path: string } };
    expect(bytes.equals(readFileSync(sasplay.path)), 'the very file that an export writes').toBe(true);
    // How loud the transition was made to fit: only softer, by 24 dB at most, or nothing is said of it.
    const { provenance } = Object.entries(song.manifest.assets).find(([key, { frames }]) => /^scene-\d+-to-scene-\d+$/.test(key) && frames >= BAR)![1];
    expect(provenance, 'it says where it came from').toBeTruthy();
    const { approveGainDb = -1 } = provenance as { approveGainDb?: number };
    expect(approveGainDb).toBeGreaterThanOrEqual(-24);
    expect(approveGainDb).toBeLessThan(0);
    // Nothing of this computer or of what made the sound.
    expect(JSON.stringify(song.manifest)).not.toMatch(/VST3|\.vst|\.component|\/private|\/Users|tone.*\.wav/i);
    for (const place of [homedir(), info.outputDir]) expect(bytes.includes(place), place).toBe(false);

    // By command the same song again: the same link. The list is there after a reload.
    expect(await settled(page, 'publish_song', { title: 'Night Drive' })).toMatchObject({ again: true, song: { id, link: `https://music.test/s/${id}` } });
    expect([...service.songs.keys()]).toEqual([id]);
    await page.reload();
    await page.getByTestId('arrangement-publish').click();
    await expect(page.getByTestId('publish-songs')).toContainText('Night Drive');
    await expect(page.getByTestId('publish-account')).toHaveCount(0);
    await page.getByRole('button', { name: 'Close', exact: true }).click();

    // Somebody else at this computer sees whose songs these are, and not the songs.
    await service.signInAs('ben');
    await page.getByTestId('arrangement-publish').click();
    await expect(page.getByTestId('publish-account')).toContainText('You are signed in as ben of the band.');
    await expect(page.getByTestId('publish-songs')).toHaveCount(0);
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await service.signInAs('ann');

    await page.getByTestId('arrangement-publish').click();
    await page.getByTestId('publish-take-down').click();
    expect([...service.songs.keys()], 'it asks first').toEqual([id]);
    await page.getByTestId('publish-take-down-yes').click();
    await expect(page.getByTestId('publish-songs')).toHaveCount(0);
    expect([...service.songs.keys()]).toEqual([]);
    await page.getByRole('button', { name: 'Close', exact: true }).click();

    // By command alone: the whole song stands on the site for everybody, and is gone again.
    const { song: byCommand } = await settled(page, 'publish_song', { title: 'By Command', everybody: true }) as { song: { id: string } };
    const there = [...service.songs];
    expect(there.map(([key, { title, visibility }]) => [key, title, visibility])).toEqual([[byCommand.id, 'By Command', 'public']]);
    expect(there[0]![1].bytes.equals(bytes), 'the same sound as before').toBe(true);
    await expectGlyphs(page, there[0]![1].glyphs, ['A', 'B']);
    await tool(page, 'take_down_song', { id: byCommand.id });
    expect([...service.songs.keys()]).toEqual([]);
    expect(service.refused).toEqual([]);
    await service.close();
  });

  test('song-publish: a window that is loaded again while the song is sent leaves room for the next one, and so does Cancel', async ({ page, electronApp }, info) => {
    test.setTimeout(180_000);
    await allow(electronApp);
    await arrangeSong(page, name => info.outputPath(name), ['A'], 'tool');
    const service = await accountService(electronApp);
    const letGo = service.hold();
    await publish(page, 'Lost');
    await expect.poll(() => service.sendings, { timeout: 90_000 }).toBe(1);
    await page.reload();

    await publish(page, 'Cancelled');
    await expect.poll(() => service.sendings, { timeout: 90_000 }).toBe(2);
    await page.getByTestId('publish-cancel').click();
    await expect(page.getByTestId('publish-failed')).toContainText('Publishing was cancelled.');
    await page.getByRole('button', { name: 'Close', exact: true }).click();

    letGo();
    await publish(page, 'Night Drive');
    await expect(page.getByTestId('publish-link')).toHaveValue(/^https:/, { timeout: 90_000 });
    expect([...service.songs.values()].map(({ title }) => title)).toEqual(['Night Drive']);
    expect(service.refused).toEqual([]);
    await service.close();
  });

  test('song-publish: for everybody or by its link only; the link is copied and opened, and a song stays when one thinks again', async ({ page, electronApp }, info) => {
    test.setTimeout(180_000);
    await allow(electronApp);
    await arrangeSong(page, name => info.outputPath(name), ['A'], 'tool');
    const service = await accountService(electronApp);
    await electronApp.evaluate(({ shell }) => { shell.openExternal = async (address: string) => { (globalThis as unknown as { opened?: string }).opened = address; }; });
    // The clipboard is this computer's own, so the copy ends here.
    await page.evaluate(() => { navigator.clipboard.writeText = async (text: string) => { (window as unknown as { copied?: string }).copied = text; }; });
    await page.getByTestId('arrangement-publish').click();
    await page.getByTestId('publish-listed').check();
    await expect(page.getByTestId('publish-link-only')).not.toBeChecked();
    await page.getByTestId('publish-title').fill('For Everybody');

    const letGo = service.hold();
    await page.getByTestId('publish-start').click();
    await expect.poll(() => service.sendings, { timeout: 90_000 }).toBe(1);
    await page.getByTestId('publish-cancel').click();
    await page.getByTestId('publish-failed').getByRole('button', { name: 'Back' }).click();
    letGo();
    await expect(page.getByTestId('publish-listed'), 'what was chosen is still there').toBeChecked();
    await expect(page.getByTestId('publish-title')).toHaveValue('For Everybody');
    await page.getByTestId('publish-start').click();
    const link = page.getByTestId('publish-link');
    await expect(link).toHaveValue(/^https:/, { timeout: 90_000 });
    expect([...service.songs.values()].map(({ title, visibility }) => [title, visibility])).toEqual([['For Everybody', 'public']]);
    await page.getByTestId('publish-copy').click();
    await expect(page.getByTestId('publish-copy')).toHaveText('Copied');
    expect(await page.evaluate(() => (window as unknown as { copied?: string }).copied)).toBe(await link.inputValue());
    await page.getByTestId('publish-open-minstrel').click();
    await expect.poll(() => electronApp.evaluate(() => (globalThis as unknown as { opened?: string }).opened)).toBe(await link.inputValue());

    await page.getByTestId('publish-take-down').click();
    await page.getByRole('button', { name: 'Keep it' }).click();
    await expect(page.getByTestId('publish-take-down')).toBeVisible();
    expect(service.songs.size).toBe(1);

    // Its picture is made anew, by the button and by a tool, and the song is not sent again.
    const [id] = [...service.songs.keys()];
    await page.getByTestId('publish-update-glyphs').click();
    await expect(page.getByTestId('publish-glyphs-state')).toContainText('“For Everybody” shows the Glyphs of this project now.');
    await tool(page, 'update_song_glyphs', { id });
    await tool(page, 'update_song_glyphs', { id, reset: true });
    expect(service.newGlyphs.map((one) => [one.id, one.sceneGlyphs?.length ?? null])).toEqual([[id, 1], [id, 1], [id, null]]);
    expect(service.newGlyphs[1]!.sceneGlyphs).toEqual(service.newGlyphs[0]!.sceneGlyphs);
    expect(service.sendings).toBe(2);
    await page.getByRole('button', { name: 'Dismiss publish dialog' }).click();
    await expect(page.getByTestId('song-publish')).toBeHidden();
    await page.getByTestId('arrangement-publish').click();
    await page.getByTestId('publish-listed').check();
    await page.getByTestId('publish-link-only').check();
    await expect(page.getByTestId('publish-listed')).not.toBeChecked();
    expect(service.refused).toEqual([]);
    await service.close();
  });
});
