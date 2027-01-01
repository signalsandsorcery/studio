import { fileURLToPath } from 'node:url';
import type { Locator, Page } from '@playwright/test';
import { apiReady, openPanel, SYNTH } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { allow, compose, panel, readWav, settled, tool } from './tones';

/** The built-in synth's sounds, found with the buttons of a track: the dice, the next of kin, the star and the ban, in this song and the next. */

test.describe('Sounds by dice, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(180_000);

  /** One track with four notes and a bell for a sound; the page is ready to press. */
  const withBell = async (page: Page, sceneId: string, preset: string): Promise<{ id: string; row: Locator }> => {
    const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'Lead', role: 'lead', loadSynth: true }) as { id: string };
    await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: [0, 4, 8, 12].map((startBeat) => ({ pitch: 72, startBeat, durationBeats: 3, velocity: 100 })) });
    await settled(page, 'dsl_set_preset', { track: id, preset });
    await page.reload();
    await apiReady(page);
    await openPanel(page, 'synths');
    return { id, row: page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${id}"]`) };
  };
  const patch = (page: Page, sceneId: string, id: string) => panel(page, SYNTH, sceneId, 'getRawPluginState', id, 0) as Promise<string>;
  const audio = async (page: Page, sceneId: string): Promise<Float32Array> => {
    const { audio: file } = await tool(page, 'sas_render_preview', { sceneId, refresh: true, nonce: Math.random() });
    const { left } = readWav(fileURLToPath((file as { url: string }).url));
    expect(left.every(Number.isFinite)).toBe(true);
    expect(Math.sqrt(left.reduce((sum, value) => sum + value * value, 0) / left.length), 'the sound is heard').toBeGreaterThan(0.001);
    return Float32Array.from(left);
  };
  const history = async (row: Locator): Promise<Locator> => {
    if (!await row.getByTestId('sdk-track-drawer').isVisible()) await row.getByTestId('sdk-plugin-button').click();
    await row.getByTestId('sdk-drawer-tab-history').click();
    return row.getByTestId('sdk-history-list').locator('li');
  };

  test('the dice and the next of kin change the sound, a banned one is not thrown again, and a favourite is there in the next song', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    const { sceneId } = await compose(page, (name) => info.outputPath(name), []);
    const bells = (await tool(page, 'dsl_list_presets', { category: 'Bells', limit: 100 })).presets as { id: string; name: string; badgeName: string }[];
    expect(bells.length).toBeGreaterThan(20);
    const { id, row } = await withBell(page, sceneId, bells[0]!.id);
    const badge = row.getByTestId('sdk-active-preset-badge').first();
    await expect(badge, 'a sound set by a command has its name').toContainText(bells[0]!.badgeName);

    /** A press, and the sound it brought: the page names it, and the render has changed. */
    const thrown = async (button: string): Promise<string> => {
      const was = await patch(page, sceneId, id), heard = await audio(page, sceneId);
      await row.getByTestId(button).click();
      await expect.poll(() => patch(page, sceneId, id), 'another patch').not.toBe(was);
      const label = (await (await history(row)).first().getByTestId('sdk-history-entry').locator('span').first().textContent())!;
      await expect(badge).toContainText(label);
      expect(bells.map((bell) => bell.badgeName), 'a bell stays a bell').toContain(label);
      const now = await audio(page, sceneId);
      expect(now.some((value, i) => Math.abs(value - (heard[i] ?? 0)) > 0.002), `${label} sounds different`).toBe(true);
      return label;
    };
    const names = [await thrown('sdk-shuffle-button'), await thrown('sdk-shuffle-button'), await thrown('sdk-shuffle-similar-button')];
    expect(new Set(names).size, names.join(', ')).toBe(3);
    await expect(await history(row), 'the first bell and three more').toHaveCount(4);

    // The star, on the sound the track has now.
    const kept = await patch(page, sceneId, id);
    await (await history(row)).first().getByRole('button', { name: 'Favorite', exact: true }).click();
    await expect((await history(row)).first().getByRole('button', { name: 'Unfavorite' })).toBeVisible();
    await expect(row.getByTestId('sdk-global-favorite-apply')).toContainText(names[2]!);

    // All bells but four are banned by command, and one of the four by hand: the dice throw the other two.
    const left = [names[2]!, names[1]!, names[0]!, bells[0]!.badgeName];
    const others = bells.filter((bell) => !left.includes(bell.badgeName));
    for (const { id: presetId } of others) await tool(page, 'dsl_preset_prefs', { action: 'set_hidden', presetId, value: true });
    const hidden = async (): Promise<number> => ((await tool(page, 'dsl_preset_prefs', { action: 'get' })).hiddenCount as number);
    const mine = (await history(row)).filter({ hasText: names[1]! });
    await mine.getByTestId('sdk-history-hide-preset').click();
    await expect(mine.getByTestId('sdk-history-hide-preset')).toHaveAttribute('aria-pressed', 'true');
    await expect(row.getByTestId('sdk-hidden-presets-bar')).toContainText(`${others.length + 1} presets hidden from shuffle`);
    await expect.poll(hidden).toBe(others.length + 1);
    const next: string[] = [];
    for (let i = 0; i < 6; i += 1) next.push(await thrown('sdk-shuffle-button'));
    expect(next, 'the banned one').not.toContain(names[1]);
    await mine.first().getByTestId('sdk-history-hide-preset').click();
    await expect.poll(hidden, 'allowed again').toBe(others.length);
    const again: string[] = [];
    while (!again.includes(names[1]!) && again.length < 12) again.push(await thrown('sdk-shuffle-button'));
    expect(again, 'it is thrown again').toContain(names[1]);
    await row.getByTestId('sdk-reset-hidden-presets').click();
    await expect(row.getByTestId('sdk-hidden-presets-bar')).toHaveCount(0);
    await expect.poll(hidden).toBe(0);
    await tool(page, 'project_save', {});

    // An agent changes the sound: the page names the new one, and the one before it is one press away.
    const was = await patch(page, sceneId, id), label = (await badge.textContent())!;
    await settled(page, 'dsl_set_preset', { track: id, preset: bells[2]!.id });
    await expect(badge, 'the name of what is heard').toContainText(bells[2]!.badgeName);
    await (await history(row)).nth(1).getByTestId('sdk-history-entry').click();
    await expect.poll(async () => await patch(page, sceneId, id) === was, 'back').toBe(true);
    await expect(badge).toContainText(label.trim());

    // Undo takes back a throw, and Redo throws the same again; the name goes with the sound.
    const undoRedo = (which: 'undo' | 'redo') => page.evaluate((w) => (window as unknown as { electronAPI: { undo: Record<string, () => Promise<{ ok: boolean }>> } }).electronAPI.undo[w]!(), which);
    const old = { patch: await patch(page, sceneId, id), label: (await badge.textContent())!.trim() };
    await page.waitForTimeout(2500); // edits close together are one step
    const again2 = await thrown('sdk-shuffle-button');
    const fresh = await patch(page, sceneId, id);
    expect(await undoRedo('undo')).toMatchObject({ ok: true });
    await expect.poll(async () => await patch(page, sceneId, id) === old.patch, 'Undo').toBe(true);
    await expect(badge, 'the name of what is heard').toHaveText(old.label);
    expect(await undoRedo('redo')).toMatchObject({ ok: true });
    await expect.poll(async () => await patch(page, sceneId, id) === fresh, 'Redo').toBe(true);
    await expect(badge).toContainText(again2);

    // Another song: the favourite is one press away, and it is the same patch.
    const second = await compose(page, (name) => info.outputPath(name), []);
    const other = await withBell(page, second.sceneId, bells[1]!.id);
    await other.row.getByTestId('sdk-plugin-button').click();
    await other.row.getByTestId('sdk-drawer-tab-history').click();
    await expect(other.row.getByTestId('sdk-global-favorite-apply')).toContainText(names[2]!);
    await other.row.getByTestId('sdk-global-favorite-apply').click();
    await expect.poll(async () => await patch(page, second.sceneId, other.id) === kept, 'the patch of the first song').toBe(true);
    await expect(other.row.getByTestId('sdk-active-preset-badge').first()).toContainText(names[2]!);
    await audio(page, second.sceneId);
    await other.row.getByTestId('sdk-global-favorite-remove').click();
    await expect(other.row.getByTestId('sdk-global-favorites-section')).toHaveCount(0);
    await expect.poll(async () => (await tool(page, 'dsl_preset_prefs', { action: 'get' })).favorites).toEqual([]);
  });
});
