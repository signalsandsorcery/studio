import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { coreRenderCacheDirUnder } from '../../src/main/services/core-render-cache';
import { expect, test } from './fixtures/electron-fixture';
import { SYNTH } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { allow, compose, heard, PARTS, play, readWav, tone, tool } from './tones';

/** What an agent renders, measures and is told of a scene on Desktop, held against the files themselves and against what is heard. */

/** The loudest sample of a file, in dB. */
const peakOf = (path: string): number => 20 * Math.log10(readWav(path).left.reduce((most, value) => Math.max(most, Math.abs(value)), 1e-9));
const rendered = async (page: Page, sceneId: string): Promise<string> => {
  const { jobId } = await tool(page, 'render_ensure', { sceneId, nonce: Math.random() });
  let job: Record<string, unknown> = {};
  await expect.poll(async () => { job = await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5 }); return job.error ?? job.status; }, { timeout: 60_000 }).toBe('completed');
  const path = /"filePath":"([^"]+)"/.exec(JSON.stringify(job))?.[1];
  expect(path, JSON.stringify(job).slice(0, 600)).toBeTruthy();
  return path!;
};

/** What a measuring that runs in the background comes back with. */
const answered = async (page: Page, name: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const { jobId } = await tool(page, name, params);
  let job: { status?: string; error?: string; result?: { changes?: Record<string, unknown> } } = {};
  await expect.poll(async () => { job = await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5 }); return job.error ?? job.status; }, { timeout: 60_000 }).toBe('completed');
  return job.result!.changes!;
};

test.describe('Rendering and measuring by tools in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);

  test('a scene is rendered at the level that was set, and its stale files are deleted', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    const { sceneId } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const plain = await rendered(page, sceneId);
    const before = peakOf(plain);
    expect(before, 'the file has the tone').toBeGreaterThan(-40);
    const { config } = await tool(page, 'scene_get_render_config', { sceneId }) as { config: { master_gain_db: number } };
    await tool(page, 'scene_set_render_config', { sceneId, config: { ...config, master_gain_db: config.master_gain_db - 12 } });
    const soft = await rendered(page, sceneId);
    expect(before - peakOf(soft), '12 dB softer in the file').toBeCloseTo(12, 0);

    await tool(page, 'render_mark_stale', { sourceId: sceneId, sourceType: 'scene' });
    expect(existsSync(soft), 'stale, and still there').toBe(true);
    await tool(page, 'render_cleanup_stale', {});
    expect(existsSync(soft), 'deleted').toBe(false);
    const again = await rendered(page, sceneId);
    expect(before - peakOf(again), 'rendered again, at the same level').toBeCloseTo(12, 0);
  });

  test('what the measuring tools say is what the files and the scene are', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    const { sceneId } = await compose(page, name => info.outputPath(name), PARTS);
    const file = info.outputPath('known.wav');
    writeFileSync(file, tone(440, 0.25, 3));
    const { features } = await answered(page, 'sas_analyze_audio', { path: file, analyses: ['bpm', 'loudness'] }) as { features: Record<string, number> };
    expect(features).toMatchObject({ sampleRate: 48_000, channels: 1 });
    expect(features.durationSeconds).toBeCloseTo(3, 1);
    expect(features.peakDb, 'a quarter of full scale').toBeCloseTo(-12, 0);

    const { measurements } = await tool(page, 'sas_measure', { sceneId, ids: ['structural-1', 'silence-1'] }) as { measurements: { id: string; values: Record<string, unknown> | null }[] };
    const values = Object.fromEntries(measurements.map(one => [one.id, one.values]));
    expect(values['structural-1']).toMatchObject({ bars: 4 });
    // It measures the mix as it plays, not brought to the level of a file for the musician.
    const cache = coreRenderCacheDirUnder(process.env.HOME ?? homedir());
    const mix = readdirSync(cache).filter(name => name.startsWith(sceneId) && name.includes('_nonorm_'));
    expect(mix).toHaveLength(1);
    const own = peakOf(join(cache, mix[0]!));
    expect(own, 'it has the tones').toBeGreaterThan(-40);
    expect(Number(values['silence-1']?.peakDb), 'as loud as the file').toBeCloseTo(own, 0);
    const verdict = async (value: number) => (await tool(page, 'sas_verify_outcome', { sceneId, outcome: { version: 'outcome-1', clauses: [{ kind: 'bars', mode: 'required', evidence: [{ id: 'structural-1', field: 'bars', op: 'eq', value }] }] } })).verdict;
    expect(await verdict(4)).toBe('achieved');
    expect(await verdict(8)).toBe('failed');
    await tool(page, 'scene_set_bars', { sceneId, barLength: 8 });
    expect((await tool(page, 'sas_measure', { sceneId, ids: ['structural-1'] })).measurements, 'after a change').toMatchObject([{ values: { bars: 8 } }]);
    const steps = async () => await tool(page, 'sas_history_list', { nonce: Math.random() }) as { history: { stepId: unknown }[]; redo: { stepId: unknown }[] };
    const [newest] = (await steps()).history;
    await tool(page, 'user_undo', {});
    expect((await steps()).redo[0]?.stepId, 'the first of the history is what Undo took back').toBe(newest!.stepId);
    expect((await tool(page, 'sas_measure', { sceneId, ids: ['structural-1'], nonce: 1 })).measurements).toMatchObject([{ values: { bars: 4 } }]);

    const needs = await tool(page, 'project_dependencies', {}) as { generatorPlugins: unknown[]; audio: { blobs: unknown[] } };
    expect(JSON.stringify(needs.generatorPlugins)).toContain(SYNTH);
    expect(needs.audio.blobs, 'the two tones').toHaveLength(2);
    const playing = async () => (await tool(page, 'sas_deck_snapshot', { nonce: Math.random() }) as { loopA: { playingSceneId: string | null } }).loopA.playingSceneId;
    expect(await playing()).toBeNull();
    await play(page);
    expect((await heard(page)).level).toBeGreaterThan(-40);
    expect(await playing(), 'the scene that is heard').toBe(sceneId);
    // Where the deck is, by command: it goes on with the music, over the end of the loop.
    type Deck = { state: { isPlaying: boolean; bpm: number; timeSigNumerator: number; loopBars: number; loopCount: number; currentBar: number; currentBeat: number } };
    const at = async (): Promise<[beats: number, time: number, perMinute: number]> => {
      const { state } = (await tool(page, 'deck_get_state', { deckId: 'loop-a', nonce: Math.random() })).state as Deck;
      expect(state.isPlaying).toBe(true);
      return [((state.loopCount * state.loopBars + state.currentBar - 1) * state.timeSigNumerator) + state.currentBeat - 1, Date.now(), state.bpm];
    };
    const [first, since, bpm] = await at();
    await page.waitForTimeout(9000);
    const [later, now] = await at();
    expect(Math.abs(later - first - (now - since) / 60_000 * bpm), 'as many beats as the time holds').toBeLessThanOrEqual(1.5);
  });
});
