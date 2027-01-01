import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Locator, Page } from '@playwright/test';
import { ANIMATION_DEFS } from '../../../sas-animate-plugin/src/animation-defs';
import { openPanel } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { compose, panel, readWav, reopen, tone, tool } from './tones';

/** Every kind of animation, added and set with its card. The engine holds what each control says, and the render of the scene changes with it. */

const ANIMATE = '@signalsandsorcery/animate', SYNTH = '@signalsandsorcery/synth-generator';
type Params = Record<string, number | string | boolean>;
type Spec = { id: string; type: string; enabled: boolean; targets: string[]; params: Params; listen?: { sources: string[]; derive: string } };

/** A steady noise over a low tone, the same each time: a filter is heard in it from above and from below. */
function noise(): Buffer {
  const wav = tone(200, 0.1);
  for (let at = 44, seed = 1; at < wav.length; at += 2) {
    seed = (seed * 48_271) % 2_147_483_647;
    wav.writeInt16LE(wav.readInt16LE(at) + Math.round((seed / 2_147_483_647 - 0.5) * 3_000), at);
  }
  return wav;
}

test.describe('Animations by hand, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(170_000);

  const specs = async (page: Page, sceneId: string): Promise<Spec[]> => (await panel(page, ANIMATE, sceneId, 'getAnimateState', sceneId) as { animations: { spec: Spec }[] }).animations.map(({ spec }) => spec);
  /** How loud each sixteenth of the scene is, and how bright. */
  const shape = async (page: Page, sceneId: string): Promise<number[]> => {
    const { audio } = await tool(page, 'sas_render_preview', { sceneId, refresh: true, nonce: Math.random() });
    const { rate, left } = readWav(fileURLToPath((audio as { url: string }).url));
    const step = rate / 8, all: number[] = [];
    for (let at = 0; at + step <= Math.min(left.length, rate * 8); at += step) {
      let power = 0, turns = 0;
      for (let n = at + 1; n < at + step; n++) { power += left[n]! ** 2; turns += (left[n]! - left[n - 1]!) ** 2; }
      all.push(Math.sqrt(power / step), Math.sqrt(turns / step));
    }
    return all;
  };
  const apart = (one: number[], two: number[]): number => Math.max(...one.map((value, n) => Math.abs(value - two[n]!))) / Math.max(...one);
  const slide = (slider: Locator, value: string): Promise<void> => slider.fill(value);

  for (const family of ['cyclic', 'phrase', 'reactive', 'lab'] as const) {
    test(`${family}: each one is added, set with every control of its card, heard, switched off and removed`, async ({ page }, info) => {
      const { sceneId, ids } = await compose(page, name => info.outputPath(name), [['synth', 480, 0.1], ['bass', 120, 0.01]]);
      const [target, source] = ids as [string, string];
      const file = info.outputPath('noise.wav');
      writeFileSync(file, noise());
      await panel(page, SYNTH, sceneId, 'setTrackInstrumentSampler', target, { name: 'Noise', zones: [{ samplePath: file, rootKey: 60, minKey: 0, maxKey: 127 }] });
      await panel(page, '@signalsandsorcery/bass-generator', sceneId, 'writeMidiClip', source, { notes: [0, 4, 8, 12].map(startBeat => ({ pitch: 60, startBeat, durationBeats: 1, velocity: 100 })) });
      await tool(page, 'plugin_enable', { pluginId: ANIMATE });
      await openPanel(page, 'animate');
      const section = page.getByTestId('accordion-section-animate');
      const still = await shape(page, sceneId);
      expect(apart(still, await shape(page, sceneId)), 'the same scene sounds the same').toBeLessThan(0.02);

      await section.getByRole('button', { name: '+ Add animation' }).click();
      await section.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(section.getByTestId('animate-add-menu')).toBeHidden();

      for (const def of ANIMATION_DEFS.filter(one => one.family === family)) await test.step(def.label, async () => {
        await section.getByRole('button', { name: '+ Add animation' }).click();
        await section.getByTestId('animate-add-menu').getByRole('button', { name: new RegExp(`^${def.label} `) }).click();
        const card = section.getByTestId(`animation-card-${def.type}`);
        const spec = async (): Promise<Spec | undefined> => (await specs(page, sceneId)).find(({ type }) => type === def.type);
        const holds = (want: Record<string, unknown>, what: string): Promise<void> => expect.poll(spec, `${def.label}: ${what}`).toMatchObject(want);
        if (def.needsListen) {
          await card.getByTestId('picker-listen').getByRole('button', { name: 'bass' }).click();
          await expect(card.getByTestId('picker-targets').getByRole('button', { name: 'bass' }), 'a track does not listen to itself').toBeDisabled();
        }
        await card.getByTestId('picker-targets').getByRole('button', { name: 'synth' }).click();
        await holds({ enabled: true, targets: [target] }, 'its track');
        if (def.needsListen) {
          for (const derive of ['ghost-four-floor', 'ghost-eighths', 'midi-onsets']) {
            await card.getByLabel('listen derivation').selectOption(derive);
            await holds({ listen: { sources: [source], derive } }, derive);
          }
          await expect(card.getByText('4 triggers')).toBeVisible();
        }
        if (def.knobs.includes('shape')) for (const shape of ['triangle', 'saw', 'square', 'random', 'sine']) {
          await card.getByRole('button', { name: shape, exact: true }).click();
          await holds({ params: { shape } }, shape);
        }
        if (def.knobs.includes('filterKind')) for (const [name, filter] of [['low-pass ↓', 'lp'], ['high-pass ↑', 'hp']] as const) {
          await card.getByRole('button', { name }).click();
          await holds({ params: { filter } }, name);
        }
        for (const preset of def.presets ?? []) {
          await card.getByRole('button', { name: preset.label, exact: true }).click();
          await holds({ params: preset.params }, preset.label);
        }
        if (def.knobs.includes('rate')) for (const [name, rateQn] of [['1/8T', 1 / 3], ['1/4', 1]] as const) {
          await card.getByLabel('rate', { exact: true }).selectOption(name);
          await expect.poll(async () => Number((await spec())?.params.rateQn), name).toBeCloseTo(rateQn, 3);
        }
        if (def.knobs.includes('resonance')) { await slide(card.getByLabel('resonance'), '0.1'); await holds({ params: { resonance01: 0.1 } }, 'resonance'); }
        if (def.knobs.includes('depthOct')) { await slide(card.getByLabel('filter depth (octaves)'), '6'); await holds({ params: { depthOct: 6 } }, 'depth'); }
        if (def.knobs.includes('phaseSpread')) for (const phaseSpread of [false, true]) {
          await card.getByRole('checkbox', { name: 'spread phase across targets' }).setChecked(phaseSpread);
          await holds({ params: { phaseSpread } }, 'phase');
        }
        if (def.knobs.includes('lengthBars')) for (const [name, lengthBars] of [['1 bar', 1], ['2 bars', 2]] as const) {
          await card.getByRole('button', { name, exact: true }).click();
          await holds({ params: { lengthBars } }, name);
        }
        if (def.knobs.includes('amount')) { await slide(card.getByLabel('amount'), '0.9'); await holds({ params: { amount: 0.9 } }, 'amount'); await expect(card.getByText('90%')).toBeVisible(); }

        const moved = await shape(page, sceneId);
        expect(apart(still, moved), `${def.label} is heard`).toBeGreaterThan(0.1);
        await card.getByRole('checkbox', { name: `${def.label} enabled` }).uncheck();
        await holds({ enabled: false }, 'off');
        expect(apart(still, await shape(page, sceneId)), `${def.label} switched off is not heard`).toBeLessThan(0.02);
        await card.getByRole('checkbox', { name: `${def.label} enabled` }).check();
        await holds({ enabled: true }, 'on again');
        if (def === ANIMATION_DEFS.find(one => one.family === family)) {
          const kept = await spec();
          await reopen(page, sceneId);
          await openPanel(page, 'animate');
          await expect(card).toBeVisible();
          expect(await spec(), 'kept with the song').toEqual(kept);
          expect(apart(moved, await shape(page, sceneId)), 'and sounds as before').toBeLessThan(0.02);
        }
        await card.getByRole('button', { name: `remove ${def.label}` }).click();
        await expect(card).toHaveCount(0);
        await expect.poll(async () => (await specs(page, sceneId)).length).toBe(0);
        expect(apart(still, await shape(page, sceneId)), `${def.label} removed leaves nothing behind`).toBeLessThan(0.02);
      });
    });
  }
});
