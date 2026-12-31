/** The loop brackets on a scene's bar track, dragged by hand and judged by the sound and the playhead. */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import type { Page } from '@playwright/test';
import { openNewProject } from './helpers/page-host';
import { still } from './helpers/studio-harness';
import { SYNTH } from '../flows/studio-page';

type Audio = {
  play(): Promise<{ success: boolean }>; setMuted(muted: boolean): unknown;
  getState(): { positionBeats: number; playing: boolean };
};
type Lab = { __SAS_BROWSER_AUDIO__: Audio; electronAPI: { pluginHost: { invoke(...args: unknown[]): Promise<unknown> } } };

/** For `ms`: the range the playhead covered, and the longest time without sound. */
const listen = (page: Page, ms: number) => page.evaluate(async ({ plugin, ms }) => {
  const lab = window as unknown as Lab;
  await new Promise((resolve) => setTimeout(resolve, 600));
  const beats: number[] = [];
  let quiet = 0;
  let heard = performance.now();
  for (const end = heard + ms; performance.now() < end; await new Promise((resolve) => setTimeout(resolve, 25))) {
    beats.push(lab.__SAS_BROWSER_AUDIO__.getState().positionBeats);
    const level = (await lab.electronAPI.pluginHost.invoke(plugin, 'getPanelBusLevels', [])) as { leftDb: number };
    if (level.leftDb > -60) heard = performance.now();
    quiet = Math.max(quiet, performance.now() - heard);
  }
  return { from: Math.min(...beats), to: Math.max(...beats), quiet };
}, { plugin: SYNTH, ms });

test('loop-markers: brackets dragged on the bar track loop only those bars, and a double-click clears them @web', async ({ page }) => {
  test.setTimeout(90_000);
  const web = await openNewProject(page, 'Markers');
  const track = await web.plugin<{ id: string }>('createTrack', [{ name: 'Bar one', role: 'lead', meta: { presetId: 'lead-bright-square' } }]);
  // Four bars at 120 BPM, two seconds each: sound in the first bar only.
  const notes = Array.from({ length: 8 }, (_, i) => ({ pitch: 64, velocity: 100, startBeat: i / 2, durationBeats: 0.5 }));
  await web.plugin('writeMidiClip', [track.id, { startTime: 0, endTime: 8, tempo: 120, notes }]);
  await page.evaluate(async () => {
    const audio = (window as unknown as Lab).__SAS_BROWSER_AUDIO__;
    audio.setMuted(false);
    if (!(await audio.play()).success) throw new Error('Play refused');
  });
  const whole = await listen(page, 9000);
  expect(whole.to, 'the playhead passes the first bar').toBeGreaterThan(8);
  expect(whole.quiet, 'and three of the four bars are silent').toBeGreaterThan(3000);

  const scenes = page.getByTestId('accordion-header-scenes');
  if ((await scenes.getAttribute('aria-expanded')) === 'false') await scenes.click();
  const end = page.getByTestId(/-loop-end$/).first();
  const start = page.getByTestId(/-loop-start$/).first();
  await still(end);
  const [a, b] = [await start.boundingBox(), await end.boundingBox()];
  if (!a || !b) throw new Error('No brackets on the page');
  const [left, right, y] = [a.x + a.width / 2, b.x + b.width / 2, b.y + b.height / 2];
  await page.mouse.move(right, y);
  await page.mouse.down();
  await page.mouse.move(left + (right - left) / 4, y, { steps: 8 });
  await page.mouse.up();

  const looped = await listen(page, 6000);
  expect(looped.to, 'the playhead stays in the first bar').toBeLessThan(4);
  expect(looped.quiet, 'the first bar sounds again and again').toBeLessThan(700);

  await page.getByTestId(/-window$/).first().dblclick();
  const cleared = await listen(page, 9000);
  expect(cleared.to, 'the whole scene plays again').toBeGreaterThan(8);
  expect(cleared.quiet, 'with its silent bars').toBeGreaterThan(3000);
});

test('loop-markers: markers set in one project are not in the next one @web', async ({ page }) => {
  await openNewProject(page, 'Marked');
  // Both projects in one page, as the New button makes them: a reload would forget the markers anyway.
  const seen = await page.evaluate(async () => {
    type Range = { startBar: number; endBar: number };
    const { binding, projectBinding, scene } = (window as unknown as { electronAPI: {
      binding: { newProject(options: { name: string }): Promise<{ success: boolean }> };
      projectBinding: { getCurrentProject(): Promise<{ project: { active_scene_id: string } }> };
      scene: { setLoopRange(id: string, range: Range): Promise<{ success: boolean }>; getLoopRanges(ids: string[]): Promise<unknown> };
    } }).electronAPI;
    const active = async () => (await projectBinding.getCurrentProject()).project.active_scene_id;
    const read = async () => JSON.stringify(await scene.getLoopRanges([await active()]));
    const first = await active();
    const clear = await read();
    await scene.setLoopRange(first, { startBar: 1, endBar: 2 });
    const marked = await read();
    if (!(await binding.newProject({ name: 'Not marked' })).success) throw new Error('No new project');
    return { first, clear, marked, second: await active(), next: await read() };
  });
  expect(seen.marked).not.toBe(seen.clear);
  expect(seen.second, 'both projects start with the same scene id').toBe(seen.first);
  expect(seen.next).toBe(seen.clear);
});
