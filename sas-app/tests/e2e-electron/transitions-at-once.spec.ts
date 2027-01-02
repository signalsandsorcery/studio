import { existsSync, readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { accountService } from './account-service';
import { arrangeSong } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { readSong, spoiled } from './player-file';
import { allow, settled, tool } from './tones';

/** Several transitions at the same time, by the Transitions tab. The service is this test's own, and answers when the test lets it. */

type Kept = { pairs: Record<string, { all: { id: string }[] }> };

test.describe('Several transitions at the same time, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('each row has its own spinner, a second one is made meanwhile, one button makes all, and none of them is lost', async ({ page, electronApp }, info) => {
    test.setTimeout(300_000);
    await allow(electronApp);
    const folder = await electronApp.evaluate(({ app }) => app.getPath('appData')).then((data) => path.join(data, 'signals-and-sorcery', 'song-transitions'));
    const before = existsSync(folder) ? readdirSync(folder) : []; // songs of other tests in the same profile
    await arrangeSong(page, (name) => info.outputPath(name), ['A', 'B', 'C'], 'tool');
    await tool(page, 'set_musical_context', { bpm: 120 });
    const service = await accountService(electronApp);
    const turns = service.oneByOne();
    await page.getByTestId('arrangement-tab-transitions').click();
    const rows = page.getByTestId('transition-pair'), spinners = page.getByTestId('transition-spinner'), made = page.getByTestId('transition-made');
    const make = (at: number) => rows.nth(at).getByTestId('transition-make');
    const waiting = (count: number): Promise<void> => expect.poll(() => turns.waiting.length, { message: 'are with the service', timeout: 60_000 }).toBe(count);
    const sending = ['arrangement-publish', 'arrangement-export'].map((id) => page.getByTestId(id));
    await expect(rows).toHaveCount(6, { timeout: 20_000 });
    const sounds = (at: number): Promise<number> => rows.nth(at).locator('audio').first().evaluate((one: HTMLAudioElement) => one.paused ? -1 : one.currentTime);
    const listen = (at: number) => rows.nth(at).getByTestId('transition-listen').first();

    // One is pressed: the spinner is on its row, and only there.
    await make(0).click();
    await expect(rows.nth(0).getByTestId('transition-spinner')).toBeVisible();
    await expect(spinners).toHaveCount(1);
    await expect(make(0)).toBeDisabled();
    for (const at of [1, 2, 3, 4, 5]) await expect(make(at), `row ${at + 1} can be pressed`).toBeEnabled();
    await expect(rows.nth(1).getByTestId('transition-kind')).toBeEnabled();
    for (const button of sending) await expect(button).toBeDisabled();

    // Another one is pressed while the first is being made: both are with the service before either has its answer.
    await make(1).click();
    await expect(spinners).toHaveCount(2);
    await waiting(2);
    expect(service.transitions, 'none was answered yet').toHaveLength(0);
    await page.screenshot({ path: info.outputPath('two-at-once.png') });
    turns.answer();
    await expect(made).toHaveCount(1, { timeout: 60_000 });
    await expect(spinners).toHaveCount(1);
    for (const button of sending) await expect(button, 'one is still being made').toBeDisabled();
    // The first is listened to while the second is being made, and plays on when that one is there.
    await listen(0).click();
    await expect.poll(() => sounds(0), 'the finished one is heard meanwhile').toBeGreaterThan(0.3);
    await expect(spinners, 'and the other one is still being made').toHaveCount(1);
    turns.answer();
    await expect(made).toHaveCount(2, { timeout: 60_000 });
    const then = await sounds(0);
    expect(then, 'it was not stopped by the answer').toBeGreaterThan(0);
    await expect.poll(() => sounds(0)).toBeGreaterThan(then);
    await listen(0).click();
    await expect.poll(() => sounds(0), 'Stop').toBe(-1);
    await expect(spinners).toHaveCount(0);
    for (const button of sending) await expect(button).toBeEnabled();

    // All of them with one button. It asks first, and the service never has more than four.
    await rows.nth(2).getByTestId('transition-kind').selectOption('filter-sweep');
    const all = page.getByTestId('transitions-generate-all'), ask = page.getByTestId('transitions-ask');
    await expect(all).toHaveText('Generate all (6)…');
    await all.click();
    await expect(ask).toContainText('Make 6?');
    await ask.getByRole('button', { name: 'Not now' }).click();
    await expect(ask).toHaveCount(0);
    await expect(spinners, 'nothing is made without a yes').toHaveCount(0);
    await all.click();
    await page.getByTestId('transitions-make-yes').click();
    await expect(spinners).toHaveCount(6);
    await waiting(4);
    // Also a row that is making another one itself.
    await listen(1).click();
    await expect.poll(() => sounds(1), 'heard while all six are being made').toBeGreaterThan(0.3);
    await listen(0).click();
    await expect.poll(() => sounds(0), 'another one instead').toBeGreaterThan(0.3);
    expect(await sounds(1), 'one at a time').toBe(-1);
    await expect(spinners).toHaveCount(6);
    await page.screenshot({ path: info.outputPath('all-at-once.png') });
    // The fifth goes as soon as one has its answer.
    turns.answer();
    await expect(spinners).toHaveCount(5, { timeout: 60_000 });
    await waiting(4);
    expect(await sounds(0), 'the answer stopped nothing').toBeGreaterThan(0.3);
    await listen(0).click();
    await expect.poll(() => sounds(0)).toBe(-1);
    turns.letGo();
    await expect(made).toHaveCount(8, { timeout: 90_000 });
    await expect(spinners).toHaveCount(0);
    await expect(page.getByTestId('transitions-count')).toContainText('6 with a transition');
    expect(turns.most, 'at the same time').toBe(4);
    expect(service.transitions).toHaveLength(8);
    expect(service.transitions.slice(2).map(({ request }) => request.type)).toContain('filter-sweep');

    // None was lost on the way to the disk, and each has its sound there and a place in the song.
    const files = readdirSync(folder);
    const lists = files.filter((name) => name.endsWith('.json') && !before.includes(name)).map((name) => Object.values((JSON.parse(readFileSync(path.join(folder, name), 'utf8')) as Kept).pairs));
    expect(lists, 'one project').toHaveLength(1);
    expect(lists[0]!.map((way) => way.all.length).sort()).toEqual([1, 1, 1, 1, 2, 2]);
    for (const { id } of lists[0]!.flatMap((way) => way.all)) expect(files).toContain(`${id}.wav`);
    const { sasplay } = await settled(page, 'arrangement_export', { path: info.outputDir, name: 'All', outputs: ['sasplay'] }) as { sasplay: { path: string; transitions: number } };
    expect(sasplay.transitions, 'two of the six ways have two, and both are chosen').toBe(8);
    expect(spoiled(readSong(readFileSync(sasplay.path)))).toEqual([]);

    // One of two is stopped in its row, and the other one is made.
    const again = service.oneByOne();
    await make(4).click();
    await make(5).click();
    await expect.poll(() => again.waiting.length, { timeout: 60_000 }).toBe(2);
    await rows.nth(4).getByTestId('transition-stop').click();
    await expect(spinners).toHaveCount(1);
    await expect(rows.nth(5).getByTestId('transition-spinner')).toBeVisible();
    await expect.poll(() => again.waiting.length, { message: 'the one that was stopped has left' }).toBe(1);
    again.answer();
    await expect(made).toHaveCount(9, { timeout: 60_000 });
    await expect(rows.nth(4).getByTestId('transition-made')).toHaveCount(1);
    await expect(rows.nth(5).getByTestId('transition-made')).toHaveCount(2);
    await expect(spinners).toHaveCount(0);
    expect(service.refused).toEqual([]);
    await service.close();
  });
});
