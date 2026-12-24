/** "Match scene levels" and the level of a scene in the Arranger: heard in the song, one Undo step, saved. */
import type { Page } from '@playwright/test';
import type { ArrangementIpcReply } from '../../src/shared/types/arrangement-editor.types';
import type { KickLevelsOutcome, KickLevelsRequest } from '../../src/shared/types/kick-levels.types';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { apiReady } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { listenAtSpeakers, loudest } from './helpers/speakers';
import { startArrangement } from './helpers/studio-harness';

test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the Grimoire Web build');
const BASS = '@signalsandsorcery/bass-generator';
const DRUMS = '@signalsandsorcery/drum-generator';
type Lab = { electronAPI: {
  deck: { setGlobalBPM(bpm: number): Promise<unknown> };
  undo: { undo(): Promise<unknown> };
  pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[], scene?: string): Promise<T> };
  projectBinding: {
    getCurrentProject(): Promise<{ project: { activeSceneId: string } }>;
    createScene(name: string): Promise<{ sceneId: string }>;
  };
  scene: { getLevels(): Promise<{ levels: Record<string, number> }> };
  arrangement: {
    seek(seconds: number): Promise<unknown>;
    normalizeKickLevels(req: KickLevelsRequest): Promise<ArrangementIpcReply<KickLevelsOutcome>>;
    setSceneGain(scene: string, gainDb: number | null): Promise<ArrangementIpcReply<true>>;
    setSceneGainsBypassed(bypassed: boolean): Promise<ArrangementIpcReply<true>>;
  };
} };

/** Two scenes of four seconds with the same held note, the second one's fader far down. */
async function song(page: Page): Promise<{ loud: string; soft: string }> {
  await listenAtSpeakers(page);
  await page.reload();
  await apiReady(page);
  await openNewProject(page, 'Levels');
  const scenes = await page.evaluate(async (bass) => {
    const { deck, pluginHost, projectBinding } = (window as unknown as Lab).electronAPI;
    await deck.setGlobalBPM(240);
    const loud = (await projectBinding.getCurrentProject()).project.activeSceneId;
    const soft = (await projectBinding.createScene('Soft')).sceneId;
    for (const [scene, volume] of [[loud, 0.75], [soft, 0.5]] as const) {
      const { id } = await pluginHost.invoke<{ id: string }>(bass, 'createTrack', [{ name: 'Low' }], scene);
      await pluginHost.invoke(bass, 'writeMidiClip', [id, { notes: [{ pitch: 40, velocity: 100, startBeat: 0, durationBeats: 16 }] }], scene);
      await pluginHost.invoke(bass, 'setTrackVolume', [id, volume], scene);
    }
    return { loud, soft };
  }, BASS);
  await startArrangement(page);
  await expect(page.getByTestId('arrangement-mode')).toHaveText('Arranging');
  return scenes;
}
/** How much louder the first scene is than the second in the song, in dB. */
async function apart(page: Page): Promise<number> {
  const heard: number[] = [];
  for (const second of [0.5, 4.5]) {
    await page.evaluate((at) => (window as unknown as Lab).electronAPI.arrangement.seek(at), second);
    await page.getByTestId('arrangement-play').click();
    await expect(page.getByTestId('arrangement-play')).toHaveText('Stop', { timeout: 15_000 });
    await page.waitForTimeout(500);
    heard.push((await loudest(page, 1500))[0]);
    await page.getByTestId('arrangement-play').click();
    await expect(page.getByTestId('arrangement-play')).toHaveText('Play');
    await page.waitForTimeout(1500);
  }
  return heard[0]! - heard[1]!;
}
const levels = (page: Page, scenes: { loud: string; soft: string }) => page.evaluate(async ({ loud, soft }) => {
  const { levels: set } = await (window as unknown as Lab).electronAPI.scene.getLevels();
  return [set[loud] ?? 0, set[soft] ?? 0];
}, scenes);

test('scene-match: the button makes two scenes equally loud in the song, Undo takes it back, and it is saved @web', async ({ page }) => {
  test.setTimeout(150_000);
  const scenes = await song(page);
  const before = await apart(page);
  expect(before, 'the first scene is louder').toBeGreaterThan(3);
  await page.getByTestId('kick-levels-run').click();
  await expect.poll(async () => Math.abs((await levels(page, scenes))[0]! - (await levels(page, scenes))[1]!), { timeout: 30_000 }).toBeGreaterThan(3);
  expect(Math.abs(await apart(page)), 'dB between the scenes').toBeLessThan(0.6);
  const matched = await levels(page, scenes);

  await page.evaluate(() => (window as unknown as Lab).electronAPI.arrangement.setSceneGainsBypassed(true));
  expect(Math.abs(await apart(page) - before), 'without the levels it is as before').toBeLessThan(0.6);
  await page.evaluate(() => (window as unknown as Lab).electronAPI.arrangement.setSceneGainsBypassed(false));

  await page.evaluate(() => (window as unknown as Lab).electronAPI.undo.undo());
  expect(await levels(page, scenes), 'one Undo').toEqual([0, 0]);
  const again = await page.evaluate(() => (window as unknown as Lab).electronAPI.arrangement.normalizeKickLevels({}));
  expect(again).toMatchObject({ ok: true, data: { status: 'applied' } });
  const twice = await page.evaluate(() => (window as unknown as Lab).electronAPI.arrangement.normalizeKickLevels({}));
  expect(twice).toMatchObject({ ok: true, data: { status: 'already-matched' } });
  await page.reload();
  await apiReady(page);
  expect(await levels(page, scenes), 'after a reload').toEqual(matched);
});

test('scene-match: the level of one scene is heard and goes back to 0 dB, and nothing is measured while it plays @web', async ({ page }) => {
  test.setTimeout(120_000);
  const scenes = await song(page);
  const before = await apart(page);
  const set = (gainDb: number | null) => page.evaluate(([scene, db]) => (window as unknown as Lab).electronAPI.arrangement.setSceneGain(scene, db), [scenes.loud, gainDb] as const);
  expect(await set(-6)).toEqual({ ok: true, data: true });
  // Two readings of the same song differ by up to 0.8 dB on a busy machine.
  expect(Math.abs(await apart(page) - (before - 6)), 'dB beside 6 dB less').toBeLessThan(1.5);
  await set(null);
  expect(await levels(page, scenes)).toEqual([0, 0]);
  expect(await page.evaluate(() => (window as unknown as Lab).electronAPI.arrangement.setSceneGain('nowhere', 1))).toMatchObject({ ok: false });
  await page.getByTestId('arrangement-play').click();
  await expect(page.getByTestId('arrangement-play')).toHaveText('Stop', { timeout: 15_000 });
  await page.getByTestId('kick-levels-run').click();
  await expect(page.getByTestId('kick-levels')).toContainText('stop playback', { timeout: 5000 });
});

test('scene-match: on the kick, two scenes with kicks of different loudness are matched, and one without a kick says so @web', async ({ page }) => {
  test.setTimeout(120_000);
  const scenes = await song(page);
  const reply = await page.evaluate(async ([drums, loud]) => {
    const { pluginHost, arrangement } = (window as unknown as Lab).electronAPI;
    const { id } = await pluginHost.invoke<{ id: string }>(drums, 'createTrack', [{ name: 'Kick', role: 'kick' }], loud);
    await pluginHost.invoke(drums, 'writeMidiClip', [id, { notes: [0, 4, 8, 12].map((startBeat) => ({ pitch: 36, velocity: 110, startBeat, durationBeats: 0.5 })) }], loud);
    return arrangement.normalizeKickLevels({ matchOn: 'kick', apply: false });
  }, [DRUMS, scenes.loud] as const);
  if (!reply.ok) throw new Error(reply.error);
  const row = (id: string) => reply.data.rows.find(({ sceneId }) => sceneId === id);
  expect(row(scenes.loud)).toMatchObject({ basis: 'kick', kickLayers: ['Kick'], kickLufs: expect.any(Number) });
  expect(row(scenes.soft)).toMatchObject({ basis: 'overall', kickLufs: null });
  expect(await levels(page, scenes), 'a dry run changes nothing').toEqual([0, 0]);
});

test('scene-match: a loud track that is muted in its scene is played by the song, so it counts @web', async ({ page }) => {
  test.setTimeout(150_000);
  const scenes = await song(page);
  await page.evaluate(async ([bass, soft]) => {
    const { pluginHost } = (window as unknown as Lab).electronAPI;
    const { id } = await pluginHost.invoke<{ id: string }>(bass, 'createTrack', [{ name: 'Loud' }], soft);
    await pluginHost.invoke(bass, 'writeMidiClip', [id, { notes: [{ pitch: 40, velocity: 127, startBeat: 0, durationBeats: 16 }] }], soft);
    await pluginHost.invoke(bass, 'setTrackVolume', [id, 0.9], soft);
    await pluginHost.invoke(bass, 'setTrackMute', [id, true], soft);
  }, [BASS, scenes.soft] as const);
  expect(await apart(page), 'the second scene is louder in the song').toBeLessThan(-2);
  await page.getByTestId('kick-levels-run').click();
  await expect.poll(async () => Math.abs((await levels(page, scenes))[0]! - (await levels(page, scenes))[1]!), { timeout: 30_000 }).toBeGreaterThan(2);
  expect(Math.abs(await apart(page)), 'dB between the scenes').toBeLessThan(1);
});
