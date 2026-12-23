import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { compose, panel, pitchOf, reopen, tone, tool } from './tones';

/** The sounds a track has had, by tools on Desktop: taken from another scene, stepped back through and marked. Judged by the pitch of the track. */

const DRUMS = '@signalsandsorcery/drum-generator';

test.describe('The sound history of a track in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('a track takes the sound of another scene\'s, goes back to the one before, and keeps its marks after a reopen', async ({ page }, info) => {
    const { sceneId } = await compose(page, name => name, []);
    const drum = async (scene: string, name: string, hertz: number) => {
      const samplePath = info.outputPath(`${name}.wav`);
      writeFileSync(samplePath, tone(hertz, 0.1));
      const { id } = await panel(page, DRUMS, scene, 'createTrack', { name, role: 'kick' }) as { id: string };
      await panel(page, DRUMS, scene, 'setTrackDrumKit', id, { samplePath });
      await panel(page, DRUMS, scene, 'writeMidiClip', id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 8, velocity: 100 }] });
      return id;
    };
    const other = String((await tool(page, 'scene_create', { name: 'Other' })).sceneId);
    const low = await drum(other, 'low', 480), high = await drum(other, 'high', 960);
    await tool(page, 'scene_activate', { sceneId });
    const track = await drum(sceneId, 'mine', 720);
    const pitch = async (trackId = track) => {
      const { audio } = await tool(page, 'sas_render_preview', { trackId, refresh: true, nonce: Math.random() });
      return pitchOf(fileURLToPath((audio as { url: string }).url));
    };
    const near = async (hertz: number, what: string) => expect(Math.abs(await pitch() - hertz), what).toBeLessThanOrEqual(3);
    const own = { low: await pitch(low), high: await pitch(high) };
    expect(own.high / own.low, 'two sounds').toBeCloseTo(2, 1);
    const history = async () => await tool(page, 'dsl_sound_history', { track, nonce: Math.random() }) as { cursor: number; entries: { favorite: boolean }[] };

    await tool(page, 'dsl_import_sound', { sourceSceneId: other, sourceTrack: low, targetTrack: track });
    await near(own.low, 'the sound of the first');
    await tool(page, 'dsl_import_sound', { sourceSceneId: other, sourceTrack: high, targetTrack: track });
    await near(own.high, 'the sound of the second');
    const { entries, cursor } = await history();
    expect(cursor, 'it stands on the newest').toBe(entries.length - 1);
    await tool(page, 'dsl_sound_restore', { track, undo: true });
    await near(own.low, 'one back');
    await tool(page, 'dsl_sound_restore', { track, index: cursor });
    await near(own.high, 'and forward');
    await tool(page, 'dsl_sound_favorite', { track, index: cursor - 1, favorite: true });

    await reopen(page, sceneId);
    await near(own.high, 'after a reopen');
    const kept = await history();
    expect([kept.cursor, kept.entries.map(entry => entry.favorite)], 'its place and its mark are saved').toEqual([cursor, entries.map((_, i) => i === cursor - 1)]);
    await tool(page, 'dsl_sound_restore', { track, index: cursor - 1 });
    await near(own.low, 'the marked one');
  });
});
