import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { openPanel, project, SYNTH } from '../flows/studio-page';
import { accountService } from './account-service';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { allow, compose, heard, panel, PARTS, play, readWav, reopen, silent, tool } from './tones';

/** What a musician sets by hand on a scene: its length, meter, chords and tempo, and which scene comes next. */

type Scene = { id: string; length_bars: number; time_signature?: string | null };
const song = async (page: Page) => await project(page) as unknown as { tempo: number; scenes: Scene[]; active_scene_id: string };

test.describe('Scenes by hand, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(180_000);

  test('length, meter, chords and tempo are the scene\'s: on the page, in the render, after Undo and after a reopen', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    const service = await accountService(electronApp);
    const { sceneId } = await compose(page, (name) => info.outputPath(name), []);
    const scene = async (): Promise<Scene> => (await song(page)).scenes.find(({ id }) => id === sceneId)!;
    await openPanel(page, 'chords');

    const cell = (bar: number, beat: number) => page.getByTestId(`chord-beat-${bar}-${beat}`);
    const all = (): Promise<string[]> => page.locator('[data-testid^="chord-beat-"]').allInnerTexts();
    const length = async (bars: number, chords: number): Promise<void> => {
      await page.getByTestId(`scene-bars-option-${bars}`).click();
      await expect(page.getByTestId(`scene-bars-option-${bars}`)).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId(/^chord-bar-\d+$/)).toHaveCount(bars);
      await expect.poll(async () => (await scene()).length_bars).toBe(bars);
      await expect.poll(async () => (await all()).length, `chords in ${bars} bars`).toBe(chords);
    };

    // Chords nobody described are cleared by another length, and one Undo brings both back.
    const plain = await all();
    expect(plain).toHaveLength(16);
    await length(2, 0);
    await page.getByTitle(/^Undo/).first().click();
    await expect.poll(all).toEqual(plain);
    await expect(page.getByTestId('scene-bars-option-4')).toHaveAttribute('aria-pressed', 'true');

    // A described scene gets new chords for each length and each meter.
    await page.getByTestId('contract-description-input').fill('a dark bossa in B flat minor');
    await page.getByTestId('contract-description-submit').click();
    await expect(page.getByTestId('accordion-section-chords')).toContainText('Bb minor');
    for (const bars of [2, 16, 8]) await length(bars, bars * 4);
    const meter = page.getByTestId('scene-timesig-select');
    for (const [wanted, inBar] of [['6/8', 6], ['4/4', 4], ['3/4', 3]] as const) {
      await meter.selectOption(wanted);
      await expect.poll(async () => (await scene()).time_signature ?? '4/4').toBe(wanted);
      await expect(meter).toHaveValue(wanted);
      await expect.poll(async () => (await all()).length, `chords in ${wanted}`).toBe(8 * inBar);
    }
    await length(4, 12);
    const described = await all();
    await page.getByTestId('chord-shuffle-button').click();
    await expect.poll(all, 'other chords').not.toEqual(described);
    await expect(page.getByTestId('chord-shuffle-button')).toHaveAttribute('title', 'Generate new chords (keep key)');

    // One beat gets another chord; the others keep theirs.
    await expect(cell(3, 2)).toBeVisible();
    const before = await all(), was = (await cell(1, 2).innerText()).trim();
    await cell(1, 2).click();
    await expect(page.getByTestId('chord-picker-beat-scope-1')).toHaveText('beat 3');
    const picked = (await page.getByTestId('chord-picker-1').locator('[data-testid^="chord-option-"]').allInnerTexts()).map((one) => one.trim()).find((one) => one[0] !== was[0])!;
    await page.getByTestId(`chord-option-${picked}`).click();
    await expect(cell(1, 2)).toHaveText(picked);
    const after = await all();
    expect(after.filter((chord, at) => chord !== before[at]), 'one beat').toHaveLength(1);
    await page.getByTitle(/^Undo/).first().click();
    await expect.poll(all, 'Undo').toEqual(before);
    await page.getByTitle(/^Redo/).first().click();
    await expect.poll(all, 'Redo').toEqual(after);

    // Two scenes hold the tempo, and say so; the last one is free to change it.
    const tempo = page.getByTestId('bpm-display');
    const others = (await song(page)).scenes.map(({ id }) => id).filter((id) => id !== sceneId);
    expect(others).toHaveLength(1);
    await expect(tempo.getByRole('button')).toHaveAttribute('title', /all scenes share one tempo/);
    await tool(page, 'scene_delete', { sceneId: others[0]! });
    await tempo.getByTitle('Click to edit BPM').click();
    await page.getByLabel('Tempo in BPM').fill('90');
    await page.getByLabel('Tempo in BPM').press('Enter');
    await expect(tempo).toHaveAttribute('data-bpm', '90');
    await expect.poll(async () => (await song(page)).tempo).toBe(90);

    // A part is written for this meter and these chords: it holds them until it is gone.
    const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'Low', role: 'bass', loadSynth: true }) as { id: string };
    await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: Array.from({ length: 12 }, (_, startBeat) => ({ pitch: 46, velocity: 110, startBeat, durationBeats: 0.9 })) });
    await expect(meter).toBeDisabled();
    await expect(page.getByTestId('chord-shuffle-button')).toHaveAttribute('title', 'Remove all tracks to unlock');
    const { audio } = await tool(page, 'sas_render_preview', { sceneId, refresh: true, nonce: Math.random() });
    const { rate, left } = readWav(fileURLToPath((audio as { url: string }).url));
    expect(left.length / rate, 'four bars of three beats at 90').toBeCloseTo((4 * 3 * 60) / 90, 1);
    const loudest = [0, 1, 2, 3].map((bar) => left.slice(Math.round(rate * (bar * 2 + 0.1)), Math.round(rate * (bar * 2 + 1.9))).reduce((most, value) => Math.max(most, Math.abs(value)), 0));
    expect(Math.min(...loudest), `each bar sounds: ${loudest.join(' ')}`).toBeGreaterThan(0.001);
    await tool(page, 'dsl_track_delete', { trackId: id });
    await expect(meter).toBeEnabled();

    await reopen(page, sceneId);
    await openPanel(page, 'chords');
    await expect(meter).toHaveValue('3/4');
    await expect(page.getByTestId('scene-bars-option-4')).toHaveAttribute('aria-pressed', 'true');
    await expect(tempo).toHaveAttribute('data-bpm', '90');
    await expect.poll(all).toEqual(after);
    expect(service.refused).toEqual([]);
    await service.close();
  });

  test('a scene chosen while another plays waits and says so, each bar is lit in its turn, and it comes in on time', async ({ page }, info) => {
    const { sceneId } = await compose(page, (name) => info.outputPath(name), [PARTS[0]]);
    const next = String((await tool(page, 'scene_create', { name: 'Next' })).sceneId);
    await tool(page, 'scene_activate', { sceneId });
    const card = (id: string) => page.locator(`[data-testid="vertical-scene-nav-scene"][data-scene-id="${id}"]`);
    await openPanel(page, 'chords');
    await page.evaluate(() => {
      const seen: string[] = [];
      Object.assign(window, { seen });
      const look = (): void => {
        const lit = [...document.querySelectorAll('[data-bar-playing="true"]')].map((bar) => bar.getAttribute('data-testid')!.replace('chord-bar-', '')).join('+');
        if (lit && seen.at(-1) !== lit) seen.push(lit);
        requestAnimationFrame(look);
      };
      look();
    });
    await play(page);
    const bars = (): Promise<string[]> => page.evaluate(() => (window as unknown as { seen: string[] }).seen);
    await expect.poll(async () => (await bars()).length, { timeout: 40_000 }).toBeGreaterThan(8);
    const seen = await bars();
    seen.forEach((bar, at) => { if (at) expect(Number(bar), `after bar ${Number(seen[at - 1]) + 1} of ${seen.join(' ')}`).toBe((Number(seen[at - 1]) + 1) % 4); });

    await openPanel(page, 'scenes');
    await expect(card(sceneId)).toHaveAttribute('data-playing', 'true');
    // At the start of a round, so that there is time to see it wait.
    await expect(page.locator('[data-bar-playing="true"], [data-testid="vertical-scene-nav-bar-track"]').first()).toBeVisible();
    await page.waitForFunction(() => (window as unknown as { seen: string[] }).seen.at(-1) === '3');
    await page.waitForFunction(() => (window as unknown as { seen: string[] }).seen.at(-1) === '0');
    await card(next).click();
    await expect(card(next).getByTestId('vertical-scene-nav-queued-label')).toBeVisible();
    await expect(card(sceneId), 'the first is still the one that is heard').toHaveAttribute('data-playing', 'true');
    expect((await heard(page, 1)).level).toBeGreaterThan(-60);
    await expect(card(next)).toHaveAttribute('data-playing', 'true', { timeout: 12_000 });
    await expect(page.getByTestId('vertical-scene-nav-queued-label')).toHaveCount(0);
    await silent(page, 'the second scene is empty');
    await play(page);
    await expect(card(next)).not.toHaveAttribute('data-playing', 'true');
  });
});
