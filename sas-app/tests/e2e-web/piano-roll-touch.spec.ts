/** A finger on the piano roll: a swipe scrolls and writes nothing, a tap writes one note, a drag on a note
 * moves it, or stretches a long one at its end, and scrolls nothing. */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { openPanel, project, tracks } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';

test('piano roll: a finger scrolls or draws, never both @web', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'only Chromium can be sent real touches that scroll');
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 660, height: 900 });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
  const { plugin } = await openNewProject(page, 'Touch');
  const track = await plugin<{ id: string }>('createTrack', [{ name: 'Lead', role: 'lead' }]);
  // Bars enough that a page this wide cannot show them all.
  const scene = (await project(page)).active_scene_id;
  await page.evaluate((id) => (window as unknown as { electronAPI: { scene: { setBars(scene: string, bars: number): Promise<unknown> } } }).electronAPI.scene.setBars(id, 16), scene);
  await openPanel(page, 'synths');
  const row = page.getByTestId('sdk-track-row-wrapper').first();
  await row.getByRole('button', { name: /^Sound of/ }).click();
  await row.getByTestId('sdk-drawer-tab-edit').click();
  const scroller = row.getByTestId('sdk-pr-scroll');
  await scroller.scrollIntoViewIfNeeded();
  await scroller.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  const at = (): Promise<number[]> => scroller.evaluate((el) => [el.scrollLeft, el.scrollTop]);
  const count = row.getByTestId('sdk-pr-note-count');

  const finger = async (from: [number, number], to: [number, number]): Promise<void> => {
    const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', x: number, y: number): Promise<unknown> =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    await send('touchStart', ...from);
    if (from[0] !== to[0] || from[1] !== to[1]) {
      for (let i = 1; i <= 10; i += 1) {
        await send('touchMove', from[0] + ((to[0] - from[0]) * i) / 10, from[1] + ((to[1] - from[1]) * i) / 10);
        await page.waitForTimeout(20);
      }
    }
    await send('touchEnd', ...to);
    await page.waitForTimeout(400);
  };
  const box = (await scroller.boundingBox())!;
  const middle: [number, number] = [box.x + box.width / 2, box.y + box.height / 2];

  const before = await at();
  await finger(middle, [middle[0], middle[1] - 60]);
  await finger(middle, [middle[0] - 80, middle[1]]);
  const scrolled = await at();
  expect(scrolled[1], 'a swipe up scrolls to lower notes').toBeGreaterThan(before[1] + 20);
  expect(scrolled[0], 'a swipe to the left scrolls to later bars').toBeGreaterThan(before[0] + 20);
  await expect(count, 'swipes write nothing').toHaveText('0 notes');

  await finger(middle, middle);
  await expect(count, 'a tap writes one note').toHaveText('1 note');
  const note = row.getByTestId('sdk-pr-note');
  const pitch = Number(await note.getAttribute('data-pitch'));
  const rests = await at();
  const own = (await note.boundingBox())!;
  const hold: [number, number] = [own.x + own.width / 3, own.y + own.height / 2];
  await finger(hold, [hold[0], hold[1] - 40]);
  expect(Number(await note.getAttribute('data-pitch')), 'a drag on the note moves it up').toBeGreaterThan(pitch);
  expect(await at(), 'and scrolls nothing').toEqual(rests);
  await expect(count).toHaveText('1 note');
  await expect.poll(async () => (await tracks(page)).length).toBe(1);

  await plugin('writeMidiClip', [track.id, { notes: [{ pitch: 72, startBeat: 0, durationBeats: 2, velocity: 100 }] }]);
  await expect(note).toHaveAttribute('data-duration-beats', '2');
  await note.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'center' }));
  const long = (await note.boundingBox())!;
  const end: [number, number] = [long.x + long.width - 6, long.y + long.height / 2];
  await finger(end, [end[0] + 48, end[1]]);
  expect(Number(await note.getAttribute('data-duration-beats')), 'a drag at the end of a long note stretches it').toBeGreaterThan(3);
  await expect(note).toHaveAttribute('data-start-beat', '0');

  const moved = (await note.boundingBox())!;
  await finger([moved.x + moved.width / 3, moved.y + moved.height / 2], [moved.x + moved.width / 3, moved.y + moved.height / 2]);
  await expect(count, 'a tap on the note removes it').toHaveText('0 notes');
});
