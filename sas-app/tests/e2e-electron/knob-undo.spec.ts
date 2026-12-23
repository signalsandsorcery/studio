import { expect, test } from './fixtures/electron-fixture';
import { SYNTH } from '../flows/studio-page';
import { isolatedWithPlugins } from './isolated-profile';
import { compose, panel, tool } from './tones';

test.describe('A turned knob of a plug-in in a disposable desktop profile', () => {
  test.skip(!isolatedWithPlugins, 'Dedicated isolated native runner with a plug-in scan required');
  test.setTimeout(120_000);

  test('is an Undo step of its own, called by its name, and the plug-in stays', async ({ page }) => {
    await expect.poll(async () => ((await tool(page, 'list_instruments', { nonce: Math.random() })).instruments as { name: string }[]).map(({ name }) => name), { timeout: 60_000 }).toContain('Surge XT');
    const { sceneId } = await compose(page, name => name, []);
    const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'Lead', role: 'lead' }) as { id: string };
    await panel(page, SYNTH, sceneId, 'loadSynthPlugin', id, 'Surge XT');
    type Knob = { name: string; index: number; currentValue: number };
    const knobs = async () => (await tool(page, 'fx_list_params', { track: 'Lead', pluginIndex: 0, nonce: Math.random() })).parameters as Knob[];
    const before = await knobs();
    const one = before.find(({ name }) => /cutoff/i.test(name))!, two = before.find(({ name }) => /resonance/i.test(name))!;
    const value = async (index: number) => (await knobs()).find(knob => knob.index === index)!.currentValue;
    const set = (index: number, to: number) => tool(page, 'fx_set_param', { track: 'Lead', pluginIndex: 0, paramIndex: index, value: to, nonce: Math.random() });
    const press = async (way: 'undo' | 'redo') => (await page.evaluate(w => (window as unknown as { electronAPI: { undo: Record<string, () => Promise<{ ok: boolean; label?: string }>> } }).electronAPI.undo[w]!(), way)).label;

    await set(one.index, 0.2);
    await page.waitForTimeout(800);
    for (const to of [0.5, 0.6, 0.7]) await set(two.index, to); // one movement
    await page.waitForTimeout(800);
    expect(await press('undo')).toBe(`${two.name} on Lead`);
    await expect.poll(() => value(two.index)).toBeCloseTo(two.currentValue, 2);
    expect(await value(one.index)).toBeCloseTo(0.2, 2);
    expect(await press('undo')).toBe(`${one.name} on Lead`);
    await expect.poll(() => value(one.index)).toBeCloseTo(one.currentValue, 2);
    expect(await press('redo')).toBe(`${one.name} on Lead`);
    await expect.poll(() => value(one.index)).toBeCloseTo(0.2, 2);
    await set(two.index, 0.9); // taken back before its step was made
    expect(await press('undo')).toBe(`${two.name} on Lead`);
    await expect.poll(() => value(two.index)).toBeCloseTo(two.currentValue, 2);
    expect(((await tool(page, 'sas_inspect_scene', { sceneId, nonce: 1 })).tracks as { name: string }[]).map(({ name }) => name)).toEqual(['Lead']);
  });

  test('joins the step it is part of: the freeze it lifts, and the plan it was in, which also takes it back when it fails', async ({ page }) => {
    await expect.poll(async () => ((await tool(page, 'list_instruments', { nonce: Math.random() })).instruments as { name: string }[]).map(({ name }) => name), { timeout: 60_000 }).toContain('Surge XT');
    const { sceneId } = await compose(page, name => name, []);
    const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'Lead', role: 'lead' }) as { id: string };
    await panel(page, SYNTH, sceneId, 'loadSynthPlugin', id, 'Surge XT');
    await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: [{ pitch: 60, startBeat: 0, durationBeats: 4, velocity: 100 }] });
    type Knob = { name: string; index: number; currentValue: number };
    const knobs = async () => (await tool(page, 'fx_list_params', { track: 'Lead', pluginIndex: 0, nonce: Math.random() })).parameters as Knob[];
    const cutoff = (await knobs()).find(({ name }) => /cutoff/i.test(name))!;
    const value = async () => (await knobs()).find(({ index }) => index === cutoff.index)!.currentValue;
    const volume = async () => ((await panel(page, SYNTH, sceneId, 'getTrackInfo', id)) as { volume?: number }).volume;
    const undo = async () => (await page.evaluate(() => (window as unknown as { electronAPI: { undo: { undo(): Promise<{ label?: string }> } } }).electronAPI.undo.undo())).label;
    const job = async (jobId: unknown) => {
      let done: Record<string, unknown> = {};
      await expect.poll(async () => { done = await page.evaluate(j => (window as unknown as { electronAPI: { tools: { execute(m: string, p: unknown): Promise<{ result?: { changes?: Record<string, unknown> } }> } } }).electronAPI.tools.execute('wait_for_job', { jobId: j, timeoutSeconds: 5, nonce: Math.random() }), jobId).then(r => r.result?.changes ?? {}); return String(done.status); }, { timeout: 60_000 }).toMatch(/completed|failed/);
      return done;
    };
    const frozen = async () => (await panel(page, SYNTH, sceneId, 'getTrackFreezeState', id) as { frozen: boolean }).frozen;

    await job((await tool(page, 'track_freeze', { track: 'Lead' })).jobId);
    expect(await frozen()).toBe(true);
    await tool(page, 'fx_set_param', { track: 'Lead', pluginIndex: 0, paramIndex: cutoff.index, value: 0.2 });
    expect(await frozen(), 'a turned knob lifts the freeze').toBe(false);
    await page.waitForTimeout(1_000);
    expect(await value()).toBeCloseTo(0.2, 2);
    expect(await undo()).toBe(`${cutoff.name} on Lead`);
    expect(await frozen(), 'one Undo: frozen again').toBe(true);
    await job((await tool(page, 'track_unfreeze', { track: 'Lead' })).jobId);
    await expect.poll(value, { message: 'and the knob is where it was' }).toBeCloseTo(cutoff.currentValue, 2);

    const loud = await volume();
    const steps = (last: Record<string, unknown>) => [
      { id: 'a', type: 'fx_set_param', inputs: { track: 'Lead', pluginIndex: 0, paramIndex: cutoff.index, value: 0.3 }, label: 'a' },
      { id: 'b', type: 'dsl_track_volume', inputs: { trackId: 'Lead', volume: 0.4 }, label: 'b' }, last];
    const plan = async (last: Record<string, unknown>) => {
      const now = new Date().toISOString();
      return job((await tool(page, 'sas_apply_plan', { nonce: Math.random(), plan: { id: `plan_${Math.random().toString(36).slice(2)}`, type: 'scene_create', intent: 'x', preconditions: {}, metadata: { created_at: now, created_by: 'cli', plan_schema_version: 1 }, rollback: { strategy: 'checkpoint_undo' }, steps: steps(last) } })).jobId);
    };
    await plan({ id: 'c', type: 'dsl_track_pan', inputs: { trackId: 'Lead', pan: 0.5 }, label: 'c' });
    await page.waitForTimeout(1_000);
    expect(await value()).toBeCloseTo(0.3, 2);
    expect(await volume()).not.toBe(loud);
    await undo();
    await expect.poll(value, { message: 'one Undo takes the whole plan back' }).toBeCloseTo(cutoff.currentValue, 2);
    expect(await volume()).toBe(loud);

    expect(JSON.stringify(await plan({ id: 'c', type: 'scene_rename', inputs: { sceneId: 'No such scene', newName: 'X' }, label: 'c' }))).toContain('rolled back (');
    await page.waitForTimeout(1_000);
    expect(await volume(), 'a plan that failed is taken back').toBe(loud);
    expect(await value()).toBeCloseTo(cutoff.currentValue, 2);
    // A plan that turned nothing but a knob before it failed.
    const now = new Date().toISOString();
    await job((await tool(page, 'sas_apply_plan', { plan: { id: 'plan_knob', type: 'scene_create', intent: 'x', preconditions: {}, metadata: { created_at: now, created_by: 'cli', plan_schema_version: 1 }, rollback: { strategy: 'checkpoint_undo' },
      steps: [steps({})[0], { id: 'c', type: 'scene_rename', inputs: { sceneId: 'No such scene', newName: 'X' }, label: 'c' }] } })).jobId);
    await page.waitForTimeout(1_000);
    expect(await value()).toBeCloseTo(cutoff.currentValue, 2);
    expect(await volume()).toBe(loud);
  });
});
