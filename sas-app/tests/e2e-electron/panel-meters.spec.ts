import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/electron-fixture';
import { apiReady, openPanel } from '../flows/studio-page';
import { isolated } from './isolated-profile';
import { allow, compose, master, panel, PARTS, play, tone, tool } from './tones';

/** What moves on the page while a scene plays, and stands still when it does not: each panel's level meter and the bar in the chords. */

/** Each panel with a strip of its own, and the panel's section on the page. */
const PANELS = [['synth-generator', 'synths'], ['bass-generator', 'bass'], ['drum-generator', 'drums'], ['instrument-generator', 'instruments'], ['loops', 'samples']] as const;

test.describe('What moves while a scene plays, in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(170_000);

  /** How far the panel's two meters are lit, in percent, every 40 ms for `ms`. */
  const lit = (page: Page, section: string, ms: number): Promise<{ left: number[]; right: number[] }> => page.evaluate(async ([id, time]) => {
    const at = (side: string) => {
      const bar = document.querySelector(`[data-testid="accordion-section-${id}"] [data-testid="bus-meter-${side}"] > div`);
      return bar ? parseFloat((bar.children[1] as HTMLElement).style.left) : NaN;
    };
    const seen = { left: [] as number[], right: [] as number[] };
    for (const end = performance.now() + (time as number); performance.now() < end; await new Promise(next => setTimeout(next, 40))) { seen.left.push(at('left')); seen.right.push(at('right')); }
    return seen;
  }, [section, ms] as const);

  test('every panel\'s meter moves with its sound, and with no other panel\'s', async ({ page, electronApp }, info) => {
    await allow(electronApp);
    const { sceneId } = await compose(page, name => info.outputPath(name), []);
    writeFileSync(info.outputPath('tone.wav'), tone(480, 0.1));
    // Eight seconds of audio for the loops: a second of sound begins every second, and half of it is silent.
    const pulse = tone(480, 0.1, 8);
    for (let frame = 0; frame < 48_000 * 8; frame++) if (frame % 48_000 >= 24_000) pulse.writeInt16LE(0, 44 + frame * 2);
    writeFileSync(info.outputPath('pulse.wav'), pulse);
    // Without a library, or sounds of the musician's own, the drums and the instruments show how to get some instead.
    for (const [kind, role] of [['drums', 'Kick'], ['instruments', 'Bass']] as const) {
      const folder = info.outputPath(kind);
      mkdirSync(join(folder, role), { recursive: true });
      writeFileSync(join(folder, role, 'own.wav'), tone(110 + Math.random(), 0.3, 1)); // a sound that is there already is not imported again
      const scan = await tool(page, 'user_sample_scan', { sourcePath: folder, kind }) as { scanId: string; groups: { sourceFolder: string; suggestedRole: string }[] };
      await tool(page, 'user_sample_import', { scanId: scan.scanId, packName: `Own ${kind}`, folderRoles: { [scan.groups[0]!.sourceFolder]: scan.groups[0]!.suggestedRole } });
    }
    const ids: Record<string, string> = {};
    // One panel's notes at a time are heard: a half note on, a half note off.
    for (const [name] of PANELS) {
      const plugin = `@signalsandsorcery/${name}`;
      if (name === 'loops') {
        const { samples } = await panel(page, plugin, sceneId, 'importSamples', [info.outputPath('pulse.wav')]) as { samples: { id: string }[] };
        ids[name] = (await panel(page, plugin, sceneId, 'createSampleTrack', samples[0]!.id, { name }) as { id: string }).id;
        await panel(page, plugin, sceneId, 'setPanelBusVolume', sceneId, -1);
        await tool(page, 'dsl_track_mute', { trackId: ids[name], mute: true });
        continue;
      }
      const { id } = await panel(page, plugin, sceneId, 'createTrack', { name, role: 'pads' }) as { id: string };
      await panel(page, plugin, sceneId, 'setTrackInstrumentSampler', id, { name, zones: [{ samplePath: info.outputPath('tone.wav'), rootKey: 60, minKey: 0, maxKey: 127 }] });
      await panel(page, plugin, sceneId, 'writeMidiClip', id, { notes: Array.from({ length: 8 }, (_, i) => ({ pitch: 60, startBeat: i * 2, durationBeats: 1, velocity: 100 })) });
      await tool(page, 'dsl_track_mute', { trackId: id, mute: true });
      ids[name] = id;
      // A panel's strip measures from the moment it is used.
      await panel(page, plugin, sceneId, 'setPanelBusVolume', sceneId, -1);
    }
    await page.reload(); await apiReady(page);
    for (const [name, section] of PANELS) {
      await openPanel(page, section);
      const meter = page.getByTestId(`accordion-section-${section}`).getByTestId('bus-meter-left');
      await expect(meter, `${section} has a meter`).toBeVisible();
      await play(page);
      // Its own track is muted, another panel's plays.
      const [loud] = PANELS.filter(([other]) => other !== name).map(([other]) => other);
      await tool(page, 'dsl_track_mute', { trackId: ids[loud!], mute: false, nonce: Math.random() });
      await expect.poll(() => master(page)).toBeGreaterThan(-60);
      await page.waitForTimeout(700);
      const others = await lit(page, section, 1_500);
      expect(Math.max(...others.left, ...others.right), `${section}: dark while ${loud} plays`).toBeLessThan(1);
      await tool(page, 'dsl_track_mute', { trackId: ids[loud!], mute: true, nonce: Math.random() });
      await tool(page, 'dsl_track_mute', { trackId: ids[name], mute: false, nonce: Math.random() });
      await page.waitForTimeout(700);
      const own = await lit(page, section, 3_000);
      for (const side of [own.left, own.right]) {
        expect(Math.max(...side), `${section}: lit by its own sound`).toBeGreaterThan(30);
        expect(Math.min(...side), `${section}: and falls between the notes`).toBeLessThan(Math.max(...side) - 15);
      }
      await play(page);
      await page.waitForTimeout(2_000);
      const still = await lit(page, section, 1_000);
      expect(Math.max(...still.left, ...still.right), `${section}: dark and still after Stop`).toBeLessThan(1);
      await tool(page, 'dsl_track_mute', { trackId: ids[name], mute: true, nonce: Math.random() });
    }
  });

  test('the chords show the bar that plays, and none after Stop', async ({ page }, info) => {
    await compose(page, name => info.outputPath(name), [PARTS[0]]);
    await openPanel(page, 'chords');
    const bars = (ms: number): Promise<string[]> => page.evaluate(async time => {
      const seen: string[] = [];
      for (const end = performance.now() + time; performance.now() < end; await new Promise(next => setTimeout(next, 50))) {
        const now = [...document.querySelectorAll('[data-bar-playing="true"]')].map(bar => bar.getAttribute('data-testid')!.replace('chord-bar-', '')).join('+');
        if (now !== (seen.at(-1) ?? '')) seen.push(now);
      }
      return seen;
    }, ms);
    expect(await bars(500), 'no bar while it stands').toEqual([]);
    await play(page);
    // Play goes on from where the deck stood, so any bar may be the first.
    const shown = (await bars(10_500)).map(Number);
    expect(shown.length, 'more than once round').toBeGreaterThan(4);
    expect(shown, 'one bar after the other').toEqual(shown.map((_, i) => (shown[0]! + i) % 4));
    await play(page);
    await expect(page.locator('[data-bar-playing="true"]')).toHaveCount(0);
  });
});
