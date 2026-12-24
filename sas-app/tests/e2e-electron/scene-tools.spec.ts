import { writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { keepCalls, whySilent } from './engine-calls';
import { expect, test } from './fixtures/electron-fixture';
import { openPanel, project, SYNTH } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { allow, compose, heard, master, panel, PARTS, play, reopen, silent, type Studio, tone, tool } from './tones';

/** The agent's tools for scenes on Desktop, heard at the master output or read from the reopened project. */

type Scene = { id: string; dbId?: string; displayName?: string; name: string; levelDb?: number };
/** Two bars at 120 beats a minute, in ms. */
const LOOP = 4000;
/** Which quarters of the loop sound. */
const quarters = async (page: Page, seconds: number): Promise<boolean[]> => (await heard(page, seconds)).quarters.map(level => level > -60);
const level = async (page: Page): Promise<number> => (await heard(page)).level;
const scenes = async (page: Page): Promise<Scene[]> => (await tool(page, 'scene_get_all', {})).scenes as Scene[];
const nameOf = async (page: Page, id: string) => { const found = (await scenes(page)).find(scene => scene.id === id || scene.dbId === id); return found?.displayName ?? found?.name; };
const trackNames = async (page: Page, sceneId: string) => (await panel(page, SYNTH, sceneId, 'getPluginTracks') as { name: string }[]).map(({ name }) => name).sort();

/** A track in the synths panel with a steady tone from `startBeat` on. */
async function part(page: Page, sceneId: string, name: string, file: string, notes: { startBeat: number; durationBeats: number }): Promise<string> {
  const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name, role: 'pads' }) as { id: string };
  await panel(page, SYNTH, sceneId, 'setTrackInstrumentSampler', id, { name, zones: [{ samplePath: file, rootKey: 60, minKey: 0, maxKey: 127 }] });
  await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: [{ pitch: 60, velocity: 100, ...notes }] });
  return id;
}

test.describe('Scene tools in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(175_000);

  test('level, mute, loop range, length and name of a scene, set by tools, are heard and kept, and Undo and Redo go through them', async ({ page }, info) => {
    const { sceneId, ids: [id] } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await play(page);
    const plain = await level(page);
    expect(plain, 'the tone is heard').toBeGreaterThan(-40);
    await tool(page, 'scene_set_level', { scene: sceneId, levelDb: -12 });
    expect(await level(page) - plain).toBeCloseTo(-12, 0);
    await tool(page, 'user_undo', {});
    expect(await level(page), 'Undo').toBeCloseTo(plain, 0);
    await tool(page, 'user_redo', {});
    expect(await level(page) - plain, 'Redo').toBeCloseTo(-12, 0);
    await tool(page, 'scene_set_mute', { sceneId, mute: true });
    expect(await level(page), 'muted').toBeLessThan(-90);
    await tool(page, 'scene_set_mute', { sceneId, mute: false });
    expect(await level(page) - plain, 'heard again, at its level').toBeCloseTo(-12, 0);

    // Four bars, a sound in the first only.
    await panel(page, SYNTH, sceneId, 'writeMidiClip', id!, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 4, velocity: 100 }] });
    await page.waitForTimeout(8000); // the long note before it sounds to the end of its loop
    expect(await quarters(page, 9)).toEqual([true, false, false, false]);
    await tool(page, 'scene_set_loop_range', { sceneId, startBar: 0, endBar: 1 });
    await page.waitForTimeout(8000); // from the next loop on
    expect((await heard(page, 6)).low, 'the first bar over and over').toBeGreaterThan(-60);
    await tool(page, 'scene_set_loop_range', { sceneId, clear: true });
    await page.waitForTimeout(2000);
    expect(await quarters(page, 9), 'the whole scene again').toEqual([true, false, false, false]);
    await tool(page, 'scene_set_bars', { sceneId, barLength: 2 });
    await page.waitForTimeout(8000);
    expect(await quarters(page, 5), 'half as long').toEqual([true, true, false, false]);

    await tool(page, 'scene_rename', { sceneId, newName: 'Night' });
    await play(page);
    await reopen(page, sceneId);
    expect(await nameOf(page, sceneId)).toBe('Night');
    await play(page);
    const again = await heard(page, 5);
    expect(again.quarters.map(value => value > -60), 'its length is kept').toEqual([true, true, false, false]);
    expect(again.quarters[0]! - plain, 'its level is kept').toBeCloseTo(-12, 0);
  });

  test('Play pressed at once after a tool chose a scene plays that scene, and the page shows it', async ({ page }, info) => {
    const { sceneId } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const empty = String((await tool(page, 'scene_create', { name: 'Empty' })).sceneId);
    for (const wait of [0, 0, 20]) {
      await tool(page, 'deck_stop_all', { nonce: Math.random() });
      await tool(page, 'scene_activate', { sceneId: empty, nonce: Math.random() });
      await expect(page.locator(`[data-scene-id="${empty}"]`).first()).toHaveAttribute('data-active', 'true');
      // In the page itself, so that nothing else happens between the tool's answer and the press.
      await page.evaluate(async ([scene, pause]) => {
        await (window as unknown as Studio).electronAPI.tools.execute('scene_activate', { sceneId: scene, nonce: Math.random() });
        if (pause) await new Promise(resolve => setTimeout(resolve, pause as number));
        document.querySelector<HTMLElement>('[data-testid="deck-play-button"]')!.click();
      }, [sceneId, wait] as const);
      await expect.poll(() => master(page), { message: 'the chosen scene is heard', timeout: 5_000 }).toBeGreaterThan(-60);
      await expect(page.locator(`[data-scene-id="${sceneId}"]`).first()).toHaveAttribute('data-active', 'true');
      expect((await project(page)).active_scene_id).toBe(sceneId);
    }
    // Whoever names a scene gets it, also right after another one was chosen.
    const named = {
      'play_scene': () => tool(page, 'play_scene', { sceneName: 'Mix', nonce: Math.random() }),
      'a panel': () => panel(page, SYNTH, sceneId, 'deckPlay', 'loop-a', sceneId, 'scene'),
      'the page, asked for a scene': () => page.evaluate(scene => (window as unknown as { electronAPI: { deck: { play: (...a: string[]) => Promise<unknown> } } }).electronAPI.deck.play('loop-a', scene, 'scene'), sceneId),
    };
    for (const [who, playIt] of Object.entries(named)) {
      await tool(page, 'deck_stop_all', { nonce: Math.random() });
      await silent(page, 'silent before');
      await tool(page, 'scene_activate', { sceneId: empty, nonce: Math.random() });
      await playIt();
      // Up to one whole loop: a held note is sometimes missed until the loop starts again. The other scene stays silent for good.
      await expect.poll(() => master(page), { message: `${who} is heard`, timeout: 12_000 }).toBeGreaterThan(-60);
      expect((await project(page)).active_scene_id, who).toBe(sceneId);
    }
  });

  test('after a panel\'s Play the marked scene, the panel\'s tracks and the sound are the scene it named', async ({ page, electronApp }, info) => {
    await keepCalls(electronApp);
    const { sceneId, ids: [loud] } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const other = String((await tool(page, 'scene_create', { name: 'Other' })).sceneId);
    writeFileSync(info.outputPath('soft.wav'), tone(480, 0.025));
    const soft = await part(page, other, 'soft', info.outputPath('soft.wav'), { startBeat: 0, durationBeats: 16 });
    await openPanel(page, 'synths');
    const shown = () => page.evaluate(() => ({
      scenes: [...new Set([...document.querySelectorAll<HTMLElement>('[data-scene-id][data-active="true"]')].map(({ dataset }) => dataset.sceneId))],
      tracks: [...document.querySelectorAll<HTMLElement>('[data-testid="accordion-section-synths"] [data-testid="sdk-track-row-wrapper"]')].map(({ dataset }) => dataset.trackId),
    }));
    const isAt = async (scene: string, track: string, why: string) => {
      await expect.poll(shown, { message: `${why}: the scene and the tracks on the page, soon`, timeout: 2_000 }).toEqual({ scenes: [scene], tracks: [track] });
      expect((await project(page)).active_scene_id, why).toBe(scene);
    };
    const levels: Record<string, number> = { [other]: 0, [sceneId]: 0 };
    for (const scene of Object.keys(levels)) {
      await tool(page, 'deck_stop_all', { nonce: Math.random() });
      await tool(page, 'scene_activate', { sceneId: scene, nonce: Math.random() });
      await isAt(scene, scene === other ? soft : loud!, 'chosen');
      await play(page);
      levels[scene] = await level(page);
      // Every later play is measured against this one: a silent one here would blame them.
      if (levels[scene]! < -60) throw new Error(`the scene to compare with is not heard\n${await whySilent(electronApp, page)}`);
    }
    expect(levels[sceneId]! - levels[other]!, 'the two scenes are told apart by ear').toBeGreaterThan(9);
    const plays = {
      'a panel': (scene: string) => panel(page, SYNTH, scene, 'deckPlay', 'loop-a', scene, 'scene'),
      'a panel in the page': (scene: string) => page.evaluate(id => (window as unknown as { electronAPI: { deck: { play: (...a: string[]) => Promise<unknown> } } }).electronAPI.deck.play('loop-a', id, 'scene'), scene),
    };
    for (const [who, playIt] of Object.entries(plays)) for (const [scene, track, left] of [[sceneId, loud!, other], [other, soft, sceneId]] as const) {
      await tool(page, 'deck_stop_all', { nonce: Math.random() });
      await tool(page, 'scene_activate', { sceneId: left, nonce: Math.random() });
      await playIt(scene);
      await isAt(scene, track, who);
      const now = await level(page);
      const why = now < -60 ? `\n${await whySilent(electronApp, page)}` : '';
      expect(Math.abs(now - levels[scene]!), `${who}: the sound is that scene's${why}`).toBeLessThan(2);
    }
    // The musician's next click counts again.
    await page.locator(`[data-scene-id="${sceneId}"]`).first().click();
    await isAt(sceneId, loud!, 'a click');
    await page.waitForTimeout(9_000);
    await isAt(sceneId, loud!, 'and later still');
  });

  test('a scene whose sounds were just given to it is heard when it is played at once', async ({ page, electronApp }, info) => {
    await keepCalls(electronApp);
    await compose(page, name => info.outputPath(name), []);
    const empty = String((await tool(page, 'scene_create', { name: 'Empty' })).sceneId);
    const waits: number[] = [];
    let why = '';
    for (let turn = 0; turn < 4; turn++) {
      const sceneId = String((await tool(page, 'scene_create', { name: `New ${turn}` })).sceneId);
      const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'pad', role: 'pads' }) as { id: string };
      await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 16, velocity: 100 }] });
      // An instrument of many files, none of which this engine has read before: they take it a moment.
      const zones = Array.from({ length: 16 }, (_, zone) => ({ samplePath: info.outputPath(`new-${turn}-${zone}.wav`), rootKey: 60, minKey: zone * 8, maxKey: zone * 8 + 7 }));
      zones.forEach(({ samplePath }, zone) => writeFileSync(samplePath, tone(300 + turn * 16 + zone, 0.1)));
      await tool(page, 'deck_stop_all', { nonce: Math.random() });
      await tool(page, 'scene_activate', { sceneId: empty, nonce: Math.random() });
      await silent(page, 'silent before');
      // In the page itself, so that nothing else happens between the calls.
      waits.push(await page.evaluate(async ([synth, scene, track, zones]) => {
        const { pluginHost, tools, masterMonitor } = (window as unknown as Studio).electronAPI;
        await pluginHost.invoke(synth, 'setTrackInstrumentSampler', [track, { name: 'new', zones }], scene);
        await tools.execute('scene_activate', { sceneId: scene, nonce: Math.random() });
        await pluginHost.invoke(synth, 'deckPlay', ['loop-a', scene, 'scene'], scene);
        const from = performance.now();
        while (performance.now() - from < 10_000 && Math.max(...Object.values(await masterMonitor.getLevels()).filter(value => typeof value === 'number')) < -60) await new Promise(next => setTimeout(next, 10));
        return Math.round(performance.now() - from);
      }, [SYNTH, sceneId, id, zones] as const));
      if (waits.at(-1)! > 1000 && !why) why = await whySilent(electronApp, page);
    }
    expect(waits.filter(wait => wait > 1000), `ms until it is heard: ${waits.join(', ')}\n${why}`).toEqual([]);
  });

  test('a queued scene comes in at the end of the loop, without a gap', async ({ page }, info) => {
    const { sceneId } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await tool(page, 'scene_set_bars', { sceneId, barLength: 2 });
    const next = String((await tool(page, 'scene_create', { name: 'Next' })).sceneId);
    writeFileSync(info.outputPath('soft.wav'), tone(480, 0.025));
    await part(page, next, 'soft', info.outputPath('soft.wav'), { startBeat: 0, durationBeats: 16 });
    await tool(page, 'scene_activate', { sceneId });
    await play(page);
    const loud = await level(page);
    // From just after the top of a loop: the level and the place in the loop, every 15 ms.
    const seen = page.evaluate(async () => {
      const { masterMonitor, deck } = (window as unknown as Studio & { electronAPI: { deck: { getPhase(id: string): Promise<{ data?: { phase: number } }> } } }).electronAPI;
      const scene = (mark: string) => document.querySelector(`[data-testid="vertical-scene-nav-scene"][data-${mark}="true"]`)?.getAttribute('data-scene-id');
      const seen: { at: number; level: number; phase: number; playing?: string | null; queued?: string | null }[] = [];
      for (const from = performance.now(); performance.now() - from < 9000; await new Promise(resolve => setTimeout(resolve, 15))) {
        const [{ leftDb }, { data }] = await Promise.all([masterMonitor.getLevels(), deck.getPhase('loop-a')]);
        seen.push({ at: performance.now() - from, level: leftDb, phase: data?.phase ?? -1, playing: scene('playing'), queued: scene('queued') });
      }
      return seen;
    });
    await expect.poll(() => page.evaluate(async () => (await (window as unknown as { electronAPI: { deck: { getPhase(id: string): Promise<{ data?: { phase: number } }> } } }).electronAPI.deck.getPhase('loop-a')).data?.phase ?? 1), { intervals: [50] }).toBeLessThan(0.3);
    const reply = await tool(page, 'scene_queue', { sceneId: next });
    expect(reply.switch, 'it waits').toBe('queued');
    const passed = (await seen).filter(({ level }) => level > -119);
    const change = passed.findIndex(({ level }, i) => i > 0 && level < loud - 9 && passed[i - 1]!.phase !== -1);
    expect(change, 'the next scene is heard').toBeGreaterThan(0);
    const phase = passed[change]!.phase;
    expect(Math.min(phase, 1 - phase), `at the top of the loop, not at ${phase}`).toBeLessThan(0.08);
    expect(passed[change + 20]!.level - loud, 'a quarter of the level').toBeCloseTo(-12, 0);
    const silence = Math.max(...passed.slice(1).map(({ at }, i) => at - passed[i]!.at));
    expect(silence, 'the longest time without sound').toBeLessThan(150);
    // The page: the bar stays on the scene that is heard, and the chosen one is marked as waiting.
    const heardAt = passed[change]!.at;
    const waiting = passed.filter(({ queued, at }) => queued && at < heardAt - 100);
    expect(waiting.length, 'the page marks a scene that waits').toBeGreaterThan(10);
    expect([...new Set(waiting.map(({ queued }) => queued))]).toEqual([next]);
    expect([...new Set(passed.filter(({ at }) => at < heardAt - 100).map(({ playing }) => playing))], 'the bar stays where the sound is').toEqual([sceneId]);
    expect([...new Set(passed.filter(({ at }) => at > heardAt + 1000).map(({ playing, queued }) => [playing, queued].join()))], 'and moves with it').toEqual([[next, undefined].join()]);
  });

  test('a scene copied, a track moved to it, a scene deleted and brought back, and a meter, by tools: heard and kept', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    const { sceneId } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await tool(page, 'scene_set_bars', { sceneId, barLength: 2 });
    await play(page);
    const one = await level(page);
    const copy = String((await tool(page, 'scene_duplicate', { sceneId })).newSceneId);
    writeFileSync(info.outputPath('more.wav'), tone(480, 0.1));
    const more = await part(page, sceneId, 'more', info.outputPath('more.wav'), { startBeat: 0, durationBeats: 16 });
    await page.waitForTimeout(LOOP); // a new note starts at the top of the loop
    expect(await level(page) - one, 'two equal tracks').toBeGreaterThan(5);
    const at = async (scene: string) => { await tool(page, 'scene_activate', { sceneId: scene }); await page.waitForTimeout(LOOP); return level(page); };
    expect(await at(copy) - one, 'the copy is its own: one track').toBeCloseTo(0, 0);

    await tool(page, 'scene_move_track', { trackId: more, targetSceneId: copy });
    await page.waitForTimeout(LOOP);
    expect(await level(page) - one, 'moved here').toBeGreaterThan(5);
    expect(await at(sceneId) - one, 'gone there').toBeCloseTo(0, 0);
    expect([await trackNames(page, sceneId), (await trackNames(page, copy)).length]).toEqual([['synth'], 2]);

    await tool(page, 'scene_delete', { sceneId: copy });
    expect(await nameOf(page, copy)).toBeUndefined();
    await tool(page, 'user_undo', {});
    expect(await nameOf(page, copy), 'one Undo').toBeDefined();

    const waltz = String((await tool(page, 'scene_create', { name: 'Waltz' })).sceneId);
    await tool(page, 'scene_set_time_signature', { sceneId: waltz, timeSignature: '3/4' });
    await tool(page, 'scene_set_bars', { sceneId: waltz, barLength: 2 });
    await part(page, waltz, 'three', info.outputPath('more.wav'), { startBeat: 0, durationBeats: 3 }); // half of two bars of three
    await play(page);
    await reopen(page, waltz);
    expect((await trackNames(page, copy)).length, 'the copy came back with its tracks').toBe(2);
    await play(page);
    expect(await quarters(page, 6), 'two bars of three beats').toEqual([true, true, false, false]);
  });
});
