/** An agent adds an effect to a track and to a panel's bus, reads its knobs and sets one: heard, undone and saved. */
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';

const BASS = '@signalsandsorcery/bass-generator';
const CHAT = '@signalsandsorcery/chat-plugin';
type Answer = { success: boolean; message?: string; changes?: { parameters?: Array<{ index: number; name: string; value: number; min: number }> } };
type Lab = {
  electronAPI: { pluginHost: { invoke: (pluginId: string, method: string, args?: unknown[]) => Promise<unknown> }; undo: { undo: () => Promise<unknown> } };
  __SAS_BROWSER_AUDIO__: { play: () => Promise<{ success: boolean }>; setMuted: (muted: boolean) => unknown };
};
const tool = async (page: Page, name: string, params: Record<string, unknown>): Promise<Answer> => {
  const answer = (await page.evaluate(([p, n, a]) => (window as unknown as Lab).electronAPI.pluginHost.invoke(p, 'executeAppTool', [n, a]),
    [CHAT, name, params] as const)) as Answer;
  expect(answer.success, `${name}: ${answer.message}`).toBe(true);
  return answer;
};
const play = (page: Page): Promise<void> => page.evaluate(async () => {
  const audio = (window as unknown as Lab).__SAS_BROWSER_AUDIO__;
  audio.setMuted(false);
  if (!(await audio.play()).success) throw new Error('Play refused');
});
/** The highest reading of the bass bus's meter in two seconds, in dB. */
const loudest = async (page: Page): Promise<number> => {
  await page.waitForTimeout(400);
  return page.evaluate(async (plugin) => {
    const scene = (await (window as unknown as Lab).electronAPI.pluginHost.invoke(plugin, 'getSceneList', [])) as Array<{ id: string }>;
    let peak = -120;
    for (const until = performance.now() + 2000; performance.now() < until;) {
      const levels = (await (window as unknown as Lab).electronAPI.pluginHost.invoke(plugin, 'getPanelBusLevels', [scene[0].id])) as { leftDb: number } | null;
      peak = Math.max(peak, levels?.leftDb ?? -120);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return peak;
  }, BASS);
};

async function setsAKnob(page: Page, place: Record<string, unknown>): Promise<void> {
  await bootstrapWorkstation(page);
  await page.evaluate(async (plugin) => {
    const { invoke } = (window as unknown as Lab).electronAPI.pluginHost;
    const track = (await invoke(plugin, 'createTrack', [{ name: 'Low End', role: 'bass' }])) as { id: string };
    await invoke(plugin, 'writeMidiClip', [track.id, { notes: Array.from({ length: 16 }, (_, i) => ({ pitch: 40, velocity: 110, startBeat: i, durationBeats: 1 })) }]);
  }, BASS);
  await play(page);
  // An equaliser with every band at 0 dB changes no level.
  await tool(page, 'fx_add_plugin', { ...place, pluginId: 'web-eq-3band' });
  const flat = await loudest(page);
  expect(flat).toBeGreaterThan(-60);
  const knobs = (await tool(page, 'fx_list_params', { ...place, pluginIndex: 0 })).changes?.parameters ?? [];
  const low = knobs.find((knob) => knob.name === 'Low');
  expect(low).toMatchObject({ value: 0, min: -24 });
  await tool(page, 'fx_set_param', { ...place, pluginIndex: 0, paramIndex: low?.index, value: -24 });
  const cut = await loudest(page);
  // Much of a bass note is overtones above the Low band.
  expect(flat - cut).toBeGreaterThan(3);

  await page.reload();
  await page.waitForFunction(() => !!(window as unknown as Lab).electronAPI?.pluginHost);
  await play(page);
  expect(Math.abs((await loudest(page)) - cut)).toBeLessThan(1.2);
  const kept = (await tool(page, 'fx_list_params', { ...place, pluginIndex: 0 })).changes?.parameters ?? [];
  expect(kept.find((knob) => knob.name === 'Low')?.value).toBe(-24);

  await tool(page, 'fx_set_param', { ...place, pluginIndex: 0, paramIndex: low?.index, value: 0 });
  expect(Math.abs((await loudest(page)) - flat)).toBeLessThan(1.2);
  await page.evaluate(() => (window as unknown as Lab).electronAPI.undo.undo());
  expect(Math.abs((await loudest(page)) - cut)).toBeLessThan(1.2);
}

test('agent: a knob set on an effect of a track is heard, undoes and is saved @web', async ({ page }) => {
  test.setTimeout(90000);
  await setsAKnob(page, { track: 'the low end' });
});

test('agent: a knob set on an effect of a panel bus is heard, undoes and is saved @web', async ({ page }) => {
  test.setTimeout(90000);
  await setsAKnob(page, { panel: 'bass' });
});
