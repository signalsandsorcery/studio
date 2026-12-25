import type { Page } from '@playwright/test';
import { arrangeSong } from './arranged';
import { engine } from './engine-call';
import { expect, test } from './fixtures/electron-fixture';
import { compose, heard, master, PARTS, play, tool } from './tones';

/**
 * A knob turned in a plug-in's own window is one step of Undo and is heard, in a scene and with the Arranger open.
 * It needs a plug-in host that presses in the window by itself, and a test plug-in whose window is one knob. It opens a
 * window on this computer, so it runs only when it is asked for (SAS_LAB_HAND=1). It has not run yet.
 */

const EFFECT = 'Summoner Lab Editor';
/** Where the knob stands before the press, and where the press puts it. */
const BEFORE = 0.9, TURNED = 0.2;
type Row = { name: string; index: number; currentValue: number };
type Steps = { electronAPI: { undo: Record<'undo' | 'redo', () => Promise<{ ok: boolean; label?: string }>> } };

/** What the test plug-in reads as its state: these words, in its own wrapping. */
const state = (words: string): string => {
  const text = Buffer.from(words), length = Buffer.alloc(4);
  length.writeUInt32LE(text.length);
  return Buffer.concat([Buffer.from('SASP'), Buffer.from([1, 1, 1, 0]), length, text, Buffer.alloc(4)]).toString('base64');
};
const step = (page: Page, way: 'undo' | 'redo') => page.evaluate((w) => (window as unknown as Steps).electronAPI.undo[w](), way);

async function turnAndUndo(page: Page, track: string, trackId: string, level: () => Promise<number>): Promise<void> {
  const effect = async () => ((await tool(page, 'list_effects', { nonce: Math.random() })).effects as { pluginId: string; name: string }[]).find(({ name }) => name === EFFECT)?.pluginId;
  await expect.poll(effect, { timeout: 60_000 }).toBeTruthy();
  const pluginIndex = Number((await tool(page, 'fx_add_plugin', { track, pluginId: await effect() })).pluginIndex);
  const knob = async (): Promise<Row | undefined> => {
    const found = await engine('plugin.listParameters', { trackId, pluginIndex }) as Row[] | { parameters: Row[] };
    return (Array.isArray(found) ? found : found.parameters).find(({ name }) => !/^(Dry|Wet) Level$/.test(name));
  };
  const stands = (at: number, when: string) => expect.poll(async () => (await knob())?.currentValue, { timeout: 10_000, message: `the knob ${when}` }).toBeCloseTo(at, 2);
  await expect.poll(knob, { timeout: 20_000 }).toBeTruthy();
  const { index, name } = (await knob())!;
  await engine('plugin.setRawState', { trackId, pluginIndex, state: state('UIKNOB') });
  await engine('plugin.setParameter', { trackId, pluginIndex, paramIndex: index, parameterIndex: index, paramName: name, value: BEFORE });
  await stands(BEFORE, 'before the press');
  const loud = await level();
  const depth = (await engine('intent.history')).undoDepth;

  await tool(page, 'fx_open_editor', { track, fx: EFFECT });
  await stands(TURNED, 'after the press in the window');
  await expect.poll(async () => (await engine('intent.history')).undoDepth, 'the turn is one step').toBe(depth + 1);
  const soft = await level();
  const undone = await step(page, 'undo');
  await stands(BEFORE, 'after Undo');
  const back = await level();
  const redone = await step(page, 'redo');
  await stands(TURNED, 'after Redo');
  const again = await level();
  console.log(`MEASURED undo "${undone.label}", redo "${redone.label}", heard ${[loud, soft, back, again].map((v) => v.toFixed(1)).join(' / ')} dB (before, turned, Undo, Redo)`);
  expect(undone.label).toBe(`Change sound in ${EFFECT}`);
  expect(loud - soft, 'the turn is heard').toBeGreaterThan(10);
  expect(Math.abs(loud - back), 'Undo is heard').toBeLessThan(1);
  expect(Math.abs(soft - again), 'Redo is heard').toBeLessThan(1);
}

/** The loudest reading in two and a half seconds of the arrangement. */
async function loudest(page: Page): Promise<number> {
  let most = -120;
  await page.waitForTimeout(2_500); // what was heard before the change has left the meter
  for (const end = Date.now() + 2_500; Date.now() < end;) most = Math.max(most, await master(page));
  return most;
}

test.describe('A knob turned in the window of a plug-in', () => {
  test.skip(process.env.SAS_LAB_HAND !== '1', 'Needs the test host that presses by itself');
  test.setTimeout(170_000);

  test('in a scene: it is heard, and one Undo takes it back', async ({ page }, info) => {
    const { ids } = await compose(page, (name) => info.outputPath(name), [PARTS[0]]);
    await play(page);
    await turnAndUndo(page, 'synth', ids[0]!, async () => (await heard(page)).level);
  });

  test('with the Arranger open: it is heard, and one Undo takes it back', async ({ page }, info) => {
    const song = await arrangeSong(page, (name) => info.outputPath(name), ['A', 'B']);
    await page.getByTestId('arrangement-play').click();
    await tool(page, 'arrangement_loop_instance', { index: 0 });
    await turnAndUndo(page, 'A', song.tracks.A!, () => loudest(page));
  });
});
