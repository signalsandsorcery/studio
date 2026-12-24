import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { project } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { compose, PARTS, type Studio, tool } from './tones';

/** The chat with a stand-in for the model: it answers what the test says, in the model's own wire format. Nothing leaves this Mac. */
type Call = { name: string; args: Record<string, unknown> };
type Model = typeof globalThis & { standIn?: { answers: Array<Call[] | string>; held: boolean; asked: number } };

const standIn = (app: ElectronApplication): Promise<void> => app.evaluate(() => {
  const model = globalThis as Model;
  const real = globalThis.fetch;
  model.standIn = { answers: [], held: false, asked: 0 };
  process.env.CLERK_AUTH_TOKEN = 'stand-in';
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) return real(input, init);
    if (!url.includes('treamGenerateContent')) return new Response('', { status: 503 });
    const state = model.standIn!;
    state.asked++;
    while (state.held) await new Promise(next => setTimeout(next, 20));
    const answer = state.answers.shift() ?? 'Done.';
    const parts = typeof answer === 'string' ? [{ text: answer }] : answer.map(functionCall => ({ functionCall }));
    const chunk = { candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
    return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
});
const answers = (app: ElectronApplication, next: Array<Call[] | string>, held = false): Promise<void> => app.evaluate((_electron, state) => {
  Object.assign((globalThis as Model).standIn!, state);
}, { answers: next, held, asked: 0 });
const asked = (app: ElectronApplication): Promise<number> => app.evaluate(() => (globalThis as Model).standIn!.asked);
const say = (page: Page, message: string): Promise<unknown> => page.evaluate(words =>
  (window as unknown as { electronAPI: { chatPlugin: { sendMessage(message: string): Promise<unknown> } } }).electronAPI.chatPlugin.sendMessage(words), message);
const undo = (page: Page): Promise<{ ok: boolean; label?: string }> => page.evaluate(() => (window as unknown as Studio).electronAPI.undo.undo());
const strip = async (page: Page): Promise<unknown> => {
  const [track] = (await project(page)).tracks as unknown as Array<{ volume: number; pan: number; muted: boolean }>;
  return { volume: Number(track.volume.toFixed(2)), pan: track.pan, muted: track.muted };
};

test.describe('Undo after the chat, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(120_000);

  test('a request is one step by its own words, and an edit made by hand meanwhile stays the musician\'s', async ({ page, electronApp }, info) => {
    await compose(page, name => info.outputPath(name), [PARTS[0]]);
    const [{ id: trackId }] = (await project(page)).tracks;
    const before = await strip(page);
    await standIn(electronApp);
    expect(await page.evaluate(() => (window as unknown as { electronAPI: { pluginManager: { setEnabled(id: string, on: boolean): Promise<{ success: boolean }> } } })
      .electronAPI.pluginManager.setEnabled('@signalsandsorcery/chat-panel', true))).toMatchObject({ success: true });

    const words = 'turn the synth down, to the left, and mute it';
    await answers(electronApp, [
      [{ name: 'dsl_track_volume', args: { trackId, volume: 0.2 } }, { name: 'dsl_track_pan', args: { trackId, pan: -1 } }],
      [{ name: 'dsl_track_mute', args: { trackId, mute: true } }], 'Done.']);
    await say(page, words);
    expect(await strip(page)).toEqual({ volume: 0.2, pan: -1, muted: true });
    expect(await undo(page)).toMatchObject({ ok: true, label: words });
    expect(await strip(page), 'one Undo takes back all of it').toEqual(before);

    // By hand between two calls of one request.
    await answers(electronApp, [[{ name: 'dsl_track_volume', args: { trackId, volume: 0.3 } }], [{ name: 'dsl_track_mute', args: { trackId, mute: true } }], 'Done.']);
    await electronApp.evaluate(() => {
      const state = (globalThis as Model).standIn!;
      const { shift } = state.answers;
      state.answers.shift = function (this: Array<Call[] | string>) { state.held = true; this.shift = shift; return shift.call(this); };
    });
    const turn = say(page, 'softer, then mute it');
    await expect.poll(() => asked(electronApp)).toBe(2);
    await tool(page, 'dsl_track_pan', { trackId, pan: 0.5, nonce: 1 });
    await electronApp.evaluate(() => { (globalThis as Model).standIn!.held = false; });
    await turn;
    expect(await strip(page)).toEqual({ volume: 0.3, pan: 0.5, muted: true });
    const steps: unknown[] = [];
    for (let i = 0; i < 3; i++) steps.push([(await undo(page)).label, await strip(page)]);
    expect(steps).toEqual([
      ['softer, then mute it', { volume: 0.3, pan: 0.5, muted: false }],
      ['Change track pan', { ...before as object, volume: 0.3 }],
      ['softer, then mute it', before],
    ]);

    // Asked to undo; before the chat gets to it, the musician works on.
    await tool(page, 'dsl_track_mute', { trackId, mute: true, nonce: 2 });
    await answers(electronApp, [[{ name: 'user_undo', args: {} }], 'You changed the pan meanwhile.', [{ name: 'user_undo', args: {} }], 'Done.'], true);
    const late = say(page, 'undo that');
    await expect.poll(() => asked(electronApp)).toBe(1);
    await tool(page, 'dsl_track_pan', { trackId, pan: -0.5, nonce: 3 });
    await electronApp.evaluate(() => { (globalThis as Model).standIn!.held = false; });
    await late;
    expect(await strip(page), 'nothing was taken back').toEqual({ ...before as object, pan: -0.5, muted: true });
    await say(page, 'undo the pan then');
    expect(await strip(page), 'asked again, it is what was there').toEqual({ ...before as object, muted: true });
  });
});
