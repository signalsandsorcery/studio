import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { SYNTH } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { compose, panel, PARTS, pitchOf, reopen, tool } from './tones';

/**
 * Tools that ask a model for notes, on Desktop, without a model: the app's own stand-in answers with what is in ANSWER.
 * So this says nothing about how good a model's notes are; it says that the notes that come back are the ones heard.
 */

const ANSWER = join(tmpdir(), 'model-answer.json');
/** From now on the model answers with this note, sixteen beats long. */
const answer = (pitch: number) => writeFileSync(ANSWER, JSON.stringify({
  id: 'x', object: 'chat.completion', created: 0, model: 'x', usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({
    notes: Array.from({ length: 4 }, (_, bar) => ({ pitch, start_beat: bar * 4, duration_beats: 4, velocity: 100 })), length_beats: 16 }) } }],
}));

async function run(page: Page, name: string, params: Record<string, unknown>): Promise<void> {
  const { jobId } = await tool(page, name, params);
  if (jobId) await expect.poll(async () => { const job = await tool(page, 'wait_for_job', { jobId, timeoutSeconds: 5 }); return job.error ?? job.status; }, { timeout: 60_000, message: name }).toBe('completed');
}
const pitch = async (page: Page, trackId: string) => {
  const { audio } = await tool(page, 'sas_render_preview', { trackId, refresh: true, nonce: Math.random() });
  return pitchOf(fileURLToPath((audio as { url: string }).url));
};

test.describe('Generated parts in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(150_000);
  test.beforeAll(() => { process.env.MOCK_LLM_BACKEND = '1'; process.env.MOCK_LLM_FIXTURE_FILE = ANSWER; answer(60); });
  test.afterAll(() => { delete process.env.MOCK_LLM_BACKEND; delete process.env.MOCK_LLM_FIXTURE_FILE; });

  test('the notes that come back are heard: written, revised, and for every empty track of the scene', async ({ page }, info) => {
    const { sceneId, ids: [synth] } = await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const plain = await pitch(page, synth!);
    answer(72);
    await run(page, 'dsl_generate_midi', { track: 'synth', description: 'one high note', bars: 4 });
    expect(Math.abs(await pitch(page, synth!) - 2 * plain), 'an octave higher').toBeLessThanOrEqual(4);
    answer(60);
    await run(page, 'revise_track', { trackId: synth, direction: 'an octave lower' });
    expect(Math.abs(await pitch(page, synth!) - plain), 'and back').toBeLessThanOrEqual(4);

    const { id: empty } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'empty', role: 'pads' }) as { id: string };
    await panel(page, SYNTH, sceneId, 'setTrackInstrumentSampler', empty, { name: 'empty', zones: [{ samplePath: info.outputPath('synth.wav'), rootKey: 60, minKey: 0, maxKey: 127 }] });
    answer(72);
    await run(page, 'generate_scene_midi_bulk', { sceneId, prompt: 'high' });
    expect(Math.abs(await pitch(page, empty) - 2 * plain), 'the empty one has notes now').toBeLessThanOrEqual(4);
    expect(Math.abs(await pitch(page, synth!) - plain), 'the other one keeps its own').toBeLessThanOrEqual(4);
    await reopen(page, sceneId);
    expect(Math.abs(await pitch(page, empty) - 2 * plain), 'after a reopen').toBeLessThanOrEqual(4);
  });
});
