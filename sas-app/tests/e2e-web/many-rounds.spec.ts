/** A scene of one bar over two hundred: only the sounds of the next seconds are in the page's sound graph. */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { apiReady } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';
import { listenAtSpeakers, type Speakers } from './helpers/speakers';
import { startArrangement } from './helpers/studio-harness';

test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the Grimoire Web build');
const SYNTH = '@signalsandsorcery/synth-generator';
const [LAYERS, BARS] = [16, 200];
type Reply<T> = { ok: true; data: T } | { ok: false; error: string };
type Doc = { id: string; variants: Record<string, { id: string }> };
type Lab = { counted: { started: number; now: number }; electronAPI: {
  deck: { setGlobalBPM(bpm: number): Promise<unknown> };
  scene: { setBars(id: string, bars: number): Promise<unknown> };
  pluginHost: { invoke<T>(plugin: string, method: string, args: unknown[], scene?: string): Promise<T> };
  projectBinding: { getCurrentProject(): Promise<{ project: { activeSceneId: string } }> };
  arrangement: {
    getView(): Promise<Reply<{ doc: Doc }>>;
    applyOps(id: string, ops: object[], label: string): Promise<Reply<{ ok: boolean }>>;
    play(): Promise<Reply<unknown>>;
    stop(): Promise<unknown>;
  };
} };

test('many-rounds: a short scene over many bars begins at once, and its later rounds follow in their turn @web', async ({ page }) => {
  test.setTimeout(120_000);
  await listenAtSpeakers(page);
  await page.addInitScript(() => {
    const counted = { started: 0, now: 0 };
    const { start } = AudioBufferSourceNode.prototype;
    AudioBufferSourceNode.prototype.start = function (this: AudioBufferSourceNode, ...when: number[]) {
      // Not the fades of a cut, a few milliseconds long: WebKit never says that one ended which has left the graph.
      if (this.context instanceof AudioContext && this.buffer!.duration > 0.1) {
        counted.started += 1;
        counted.now += 1;
        this.addEventListener('ended', () => { counted.now -= 1; });
      }
      start.apply(this, when as [number]);
    };
    Object.assign(window, { counted });
  });
  await page.reload();
  await apiReady(page);
  await openNewProject(page, 'Rounds');
  // A bar is one second.
  await page.evaluate(async ({ synth, layers }) => {
    const { deck, scene, pluginHost, projectBinding } = (window as unknown as Lab).electronAPI;
    await deck.setGlobalBPM(240);
    const id = (await projectBinding.getCurrentProject()).project.activeSceneId;
    await scene.setBars(id, 1);
    for (let i = 0; i < layers; i += 1) {
      const track = await pluginHost.invoke<{ id: string }>(synth, 'createTrack', [{ name: `Pad ${i}` }], id);
      await pluginHost.invoke(synth, 'setTrackPreset', [track.id, 'pad-shimmer-air'], id);
      await pluginHost.invoke(synth, 'writeMidiClip', [track.id, { notes: [{ pitch: 48 + i, velocity: 40, startBeat: 1, durationBeats: 3 }] }], id);
    }
  }, { synth: SYNTH, layers: LAYERS });
  await startArrangement(page);
  await expect(page.getByTestId('arrangement-mode')).toHaveText('Arranging');
  const seen = await page.evaluate(async (bars) => {
    const { counted, heard, electronAPI: { arrangement } } = window as unknown as Lab & Speakers;
    const wait = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });
    const view = await arrangement.getView();
    if (!view.ok) throw Error(view.error);
    const { doc } = view.data;
    const longer = await arrangement.applyOps(doc.id, Object.keys(doc.variants).map((variantId) => ({ op: 'set_variant_length', variantId, lengthBars: bars })), 'Longer');
    if (!longer.ok || !longer.data.ok) throw Error(JSON.stringify(longer));
    const pressed = performance.now();
    const played = await arrangement.play();
    if (!played.ok) throw Error(played.error);
    const [begun, atOnce] = [performance.now(), { ...counted }];
    while (Math.max(...heard()) < -60 && performance.now() - pressed < 20_000) await wait(5);
    const first = performance.now() - pressed;
    await wait(6000);
    const later = { ...counted };
    await arrangement.stop();
    // The effects ring out first.
    for (const since = performance.now(); counted.now > 0 && performance.now() - since < 10_000;) await wait(50);
    return { answered: Math.round(begun - pressed), first: Math.round(first), atOnce, later, stopped: counted.now };
  }, BARS);
  console.log(`many-rounds ${JSON.stringify(seen)}`);
  // Each layer has its loop, and a ring at the end of each of the next twenty bars or so.
  expect(seen.atOnce.now).toBeGreaterThan(LAYERS * 10);
  expect(seen.atOnce.now).toBeLessThan(LAYERS * 25);
  const rounds = (seen.later.started - seen.atOnce.started) / LAYERS;
  expect(rounds, 'the rounds of about six more seconds').toBeGreaterThan(4);
  expect(rounds).toBeLessThan(10);
  expect(seen.stopped, 'Stop leaves none behind').toBe(0);
});
