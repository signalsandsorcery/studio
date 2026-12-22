import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { exerciseFreezeBatch, expectMissingSceneRefusal } from '../flows/freeze-batch';
import { assertNoErrorBoundary } from './helpers/studio-harness';
import {
  expectPlayback, freezeScene, freezeSnapshot, inspectStem, openFreezeProject, reopenProject, trackFreezeState,
} from './helpers/stem-freeze';

// This is deliberately a state and playback check. A scene flag alone cannot
// establish that a stem was rendered. The strict tests below check that contract.
test('Freeze and unfreeze retain playable MIDI, track IDs and presets across reloads @web', async ({ page }) => {
  const { source, errors } = await openFreezeProject(page);
  const check = async (frozen: boolean) => {
    const snapshot = await freezeSnapshot(page);
    const { states, ...current } = snapshot;
    expect(current).toEqual(source);
    const state = states[source.sceneId];
    // Web stores a flag today. Once it reports the Electron aggregate, require
    // both tracks to match the requested state.
    if (typeof state === 'boolean') expect(state).toBe(frozen);
    else expect(state).toEqual({ freezable: 2, frozen: frozen ? 2 : 0 });
  };
  await check(false);
  await expectPlayback(page);
  for (const frozen of [true, false]) {
    const result = await freezeScene(page, source.sceneId, !frozen);
    expect(result.success, result.error).toBe(true);
    await check(frozen);
    await reopenProject(page, source.projectId);
    await check(frozen);
    await expectPlayback(page);
  }
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});

test('Invalid freeze targets leave the active scene and MIDI unchanged @web', async ({ page }) => {
  const { source, errors } = await openFreezeProject(page);
  const before = await freezeSnapshot(page);
  expect(before).toMatchObject(source);
  for (const unfreeze of [false, true]) {
    const refused = await freezeScene(page, '', unfreeze);
    expect(refused.success).toBe(false);
    expect(refused.error).toBeTruthy();
    expect(await freezeSnapshot(page)).toEqual(before);
  }
  await errors.assertClean();
});

test.describe('Electron freeze parity @web', () => {
  test.skip(process.env.STUDIO_PARITY !== '1', 'Run with STUDIO_PARITY=1 to require rendered stems and Electron batch semantics');

  test('Freezing a missing scene refuses without creating or selecting it', async ({ page }) => {
    const { errors } = await openFreezeProject(page);
    const before = await freezeSnapshot(page);
    await expectMissingSceneRefusal(page);
    expect(await freezeSnapshot(page)).toEqual(before);
    await errors.assertClean();
  });

  test('A single track freeze leaves its sibling live and the scene button completes then undoes the batch', async ({ page }) => {
    const { source, errors } = await openFreezeProject(page);
    const [first, other] = source.tracks;
    expect(await trackFreezeState(page, first, 'freezeTrack')).toMatchObject({ frozen: true, stale: false });
    expect(await trackFreezeState(page, other)).toMatchObject({ frozen: false, stale: false });
    const section = page.getByTestId('accordion-section-scenes');
    const header = section.locator('[aria-expanded]').first();
    if (await header.getAttribute('aria-expanded') === 'false') await header.click();
    const button = section.getByTestId('vertical-scene-nav-freeze-btn-' + source.sceneId);
    await expect(button).toHaveAccessibleName(/^Freeze .*1\/2 frozen/i);
    await button.click();
    await expect(button).toHaveAccessibleName(/^Unfreeze .*2\/2 frozen/i);
    expect(await trackFreezeState(page, other)).toMatchObject({ frozen: true, stale: false });
    await button.click();
    await expect(button).toHaveAccessibleName(/^Freeze .*0\/2 frozen/i);
    for (const track of source.tracks) {
      expect(await trackFreezeState(page, track)).toMatchObject({ frozen: false, stale: false });
    }
    await errors.assertClean();
  });

  // See main/handlers/project-binding.ts and runCoreSceneFreezeBatch. A repeat
  // freeze skips fresh tracks. An unfreeze restores their live instruments.
  test('Scene batch reports each track, skips fresh renders and restores the live tracks', async ({ page }) => {
    const { source, errors } = await openFreezeProject(page);
    const names = source.tracks.map(t => t.name);
    await exerciseFreezeBatch(page, source.sceneId, names);
    for (const track of source.tracks) {
      expect(await trackFreezeState(page, track)).toMatchObject({ frozen: false, stale: false });
    }
    const { states, ...current } = await freezeSnapshot(page);
    expect(states[source.sceneId]).toEqual({ frozen: 0, freezable: 2 });
    expect(current).toEqual(source);
    await expectPlayback(page);
    await errors.assertClean();
  });

  test('Both rendered WAVs contain isolated parts and survive reopening byte for byte', async ({ page }) => {
    const { source, errors } = await openFreezeProject(page);
    expect((await freezeScene(page, source.sceneId)).success).toBe(true);
    const read = () => Promise.all(source.tracks.map(track => inspectStem(page, track)));
    const stems = await read();
    expect(stems[0].digest).not.toEqual(stems[1].digest);
    expect(stems[0].freezeId).not.toEqual(stems[1].freezeId);
    for (const [i, stem] of stems.entries()) {
      const onset = source.tracks[i].notes[0].startBeat * 60 / source.tempo;
      expect(Math.abs(stem.onset - onset)).toBeLessThan(0.05);
      expect(stem.duration).toBeGreaterThanOrEqual(16 * 60 / source.tempo - 0.01);
    }
    await reopenProject(page, source.projectId);
    expect(await read()).toEqual(stems);
    await errors.assertClean();
  });
});
