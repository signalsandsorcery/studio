import { writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { arrangeSong, listenToBars, type Song } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated, isolatedWithPlugins } from './isolated-profile';
import { SYNTH } from '../flows/studio-page';
import { panel, settled, tool } from './tones';

/*
 * The arranger's "Match scene levels", pressed with the mouse and judged by how loud the engine plays each scene of the
 * arrangement: never by the button's own table.
 */

type Api = { electronAPI: { undo: { undo(): Promise<{ ok: boolean; label?: string }>; redo(): Promise<{ ok: boolean; label?: string }> } } };
const back = (page: Page) => page.evaluate(() => (window as unknown as Api).electronAPI.undo.undo());
const again = (page: Page) => page.evaluate(() => (window as unknown as Api).electronAPI.undo.redo());
const button = (page: Page) => page.getByTestId('kick-levels-run');
const said = (page: Page) => page.getByTestId('kick-levels-result').or(page.getByTestId('kick-levels-error'));

/** The loudest each two-bar scene gets while the arrangement plays, in dB. */
async function loud(page: Page, song: Song): Promise<Record<string, number>> {
  const names = Object.keys(song.scenes), bars = await listenToBars(page, song, { bars: names.length * 2 });
  return Object.fromEntries(names.map((name, i) => [name, Math.max(...bars.filter(({ bar }) => Math.ceil(bar / 2) === i + 1).map(({ level }) => level))]));
}

async function press(page: Page): Promise<string> {
  await button(page).click();
  await expect(button(page)).toHaveText('Match scene levels', { timeout: 60_000 });
  return await said(page).innerText();
}

/** Four hits in a bar of 4/4, a second long: a low tone that dies away in a tenth of a second. */
function hits(amplitude: number, seconds: number, every: number): Buffer {
  const rate = 48_000, frames = Math.round(rate * seconds), b = Buffer.alloc(44 + frames * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + frames * 2, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) {
    const t = (i / rate) % every;
    b.writeInt16LE(Math.round(32767 * amplitude * Math.exp(-t / 0.04) * Math.sin(2 * Math.PI * 90 * t)), 44 + i * 2);
  }
  return b;
}

test.describe('Match scene levels in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(170_000);

  test('the scenes are heard equally loud; Undo, Redo, a second press, and a press while it plays', async ({ page }, info) => {
    const song = await arrangeSong(page, name => info.outputPath(name));
    const before = await loud(page, song);
    expect(before.A! - before.B!, 'A is clearly louder than B').toBeGreaterThan(5);
    const words = await press(page), after = await loud(page, song);
    console.log('MEASURED', JSON.stringify({ before, words, after }));
    expect(Math.abs(after.A! - after.B!), `heard equally loud: ${JSON.stringify({ before, words, after })}`).toBeLessThan(0.7);

    expect((await back(page)).ok).toBe(true);
    const undone = await loud(page, song);
    expect(Math.abs(undone.A! - before.A!) + Math.abs(undone.B! - before.B!), 'one Undo: as it was').toBeLessThan(0.4);
    expect((await again(page)).ok).toBe(true);
    const redone = await loud(page, song);
    expect(Math.abs(redone.A! - after.A!) + Math.abs(redone.B! - after.B!), 'Redo: matched again').toBeLessThan(0.4);

    // The same by the tool, as an agent does it.
    expect((await back(page)).ok).toBe(true);
    await settled(page, 'arrangement_normalize_kick_levels', {});
    const byTool = await loud(page, song);
    expect(Math.abs(byTool.A! - after.A!) + Math.abs(byTool.B! - after.B!), 'by the tool: matched alike').toBeLessThan(0.4);

    expect(await press(page)).toContain('Already matched');
    const same = await loud(page, song);
    expect(Math.abs(same.A! - after.A!) + Math.abs(same.B! - after.B!), 'nothing moved').toBeLessThan(0.4);

    await page.waitForTimeout(300); // a press right after a stop counts as part of it
    await page.getByTestId('arrangement-play').click();
    await expect(page.getByTestId('arrangement-play')).toHaveText('Stop');
    await button(page).click();
    await expect(page.getByTestId('kick-levels-error'), 'refused in words').toContainText('stop playback, then match again');
    await expect(page.getByTestId('arrangement-play'), 'and the song goes on').toHaveText('Stop');
    await page.getByTestId('arrangement-play').click();
    await page.waitForTimeout(300);
    expect((await back(page)).ok).toBe(true);
    const last = await loud(page, song);
    expect(Math.abs(last.A! - before.A!) + Math.abs(last.B! - before.B!), 'the second press made no step of its own').toBeLessThan(0.4);
  });

  test('on Kick: the kicks are heard equally loud, one of them in a whole kit, and a scene with only a drum loop goes by its overall loudness', async ({ page }, info) => {
    const KICK: Record<string, number> = { A: 0.12, B: 0.3 };
    const kicks: Record<string, string> = {};
    const song = await arrangeSong(page, name => info.outputPath(name), ['A', 'B', 'C'], 'page', async (name, sceneId) => {
      const file = info.outputPath(`${name}-hits.wav`);
      if (name === 'C') {
        writeFileSync(file, hits(0.1, 2, 0.25));
        const { id } = await panel(page, '@signalsandsorcery/loops', sceneId, 'createTrack', { name: 'Drum loop' }) as { id: string };
        await panel(page, '@signalsandsorcery/loops', sceneId, 'writeAudioClip', id, file);
        const [pad] = await panel(page, SYNTH, sceneId, 'getPluginTracks') as { id: string }[];
        await panel(page, SYNTH, sceneId, 'deleteTrack', pad!.id);
        return;
      }
      writeFileSync(file, hits(KICK[name]!, 0.5, 9));
      // B's is a whole kit: a soft hat between its kicks is not one of them.
      const kit = name === 'B', hat = info.outputPath('hat.wav');
      writeFileSync(hat, hits(0.02, 0.5, 9));
      const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: `Kick ${name}`, role: kit ? 'drums' : 'kicks' }) as { id: string };
      await panel(page, SYNTH, sceneId, 'setTrackInstrumentSampler', id, { name: 'Kick', zones: [
        { samplePath: file, rootKey: 36, minKey: 0, maxKey: 40 }, { samplePath: hat, rootKey: 42, minKey: 41, maxKey: 127 }] });
      await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: Array.from({ length: kit ? 16 : 8 }, (_, i) => (
        { pitch: kit && i % 2 ? 42 : 36, startBeat: kit ? i / 2 : i, durationBeats: 0.5, velocity: 100 })) });
      kicks[name] = id;
    });
    song.tracks.C = 'none';
    const pads = async (muted: boolean) => { for (const track of ['A', 'B']) await tool(page, 'arrangement_set_track_mute', { track, muted }); };
    const mix = await loud(page, song);
    await pads(true);
    const before = await loud(page, song);
    await pads(false);
    await press(page);
    await page.getByTestId('kick-levels-details').click();
    await page.getByTestId('kick-levels-match-on').selectOption('kick');
    await expect(page.getByTestId('kick-levels-level-head')).toHaveText('Kick', { timeout: 60_000 });
    const table = await page.getByTestId('kick-levels-panel').innerText(), words = await said(page).innerText();
    await page.getByTestId('kick-levels-details').click();
    await pads(true);
    const after = await loud(page, song);
    console.log('MEASURED', JSON.stringify({ mix, before, after, words, table }));
    expect(before.B! - before.A!, 'the kicks differ clearly').toBeGreaterThan(5);
    expect(Math.abs(after.A! - after.B!), `the kicks are heard equally loud: ${JSON.stringify({ before, after, words, table })}`).toBeLessThan(0.7);
    expect(table.split('\n').find(line => line.startsWith('C\t')), table).toContain('no kick — matched on overall loudness');
    expect(after.C! - before.C!, `the drum loop goes to the overall loudness: ${table}`).toBeGreaterThan(1);
  });
});

test.describe('Match scene levels with a plug-in instrument', () => {
  test.skip(!isolatedWithPlugins, 'Needs the installed Surge XT');
  test.setTimeout(170_000);

  test('a scene that a plug-in plays is matched with the others', async ({ page }, info) => {
    let lead = '';
    const song = await arrangeSong(page, name => info.outputPath(name), ['A', 'B'], 'page', async (name, sceneId) => {
      if (name !== 'B') return;
      await expect.poll(async () => ((await tool(page, 'list_instruments', { nonce: Math.random() })).instruments as { name: string }[]).map(({ name }) => name), { timeout: 60_000 }).toContain('Surge XT');
      const [pad] = await panel(page, SYNTH, sceneId, 'getPluginTracks') as { id: string }[];
      await panel(page, SYNTH, sceneId, 'deleteTrack', pad!.id);
      const { id } = await panel(page, SYNTH, sceneId, 'createTrack', { name: 'Lead', role: 'leads' }) as { id: string };
      await panel(page, SYNTH, sceneId, 'loadSynthPlugin', id, 'Surge XT');
      await panel(page, SYNTH, sceneId, 'writeMidiClip', id, { notes: Array.from({ length: 8 }, (_, startBeat) => ({ pitch: 60, startBeat, durationBeats: 0.5, velocity: 100 })) });
      lead = id;
    });
    song.tracks.B = lead;
    const before = await loud(page, song), words = await press(page), after = await loud(page, song);
    console.log('MEASURED', JSON.stringify({ before, words, after }));
    expect(before.B!, 'the plug-in is heard').toBeGreaterThan(-60);
    // The plug-in's own peak differs by some dB from one playing to the next, so the steady scene is the one judged.
    const [, gain] = /A ([+−]?[\d.]+)/.exec(words)!;
    expect(Math.abs(after.A! - before.A! - Number(gain!.replace('−', '-'))), `A is heard as told: ${words}`).toBeLessThan(0.3);
    expect(after.A! - before.A!, 'and it was raised to the plug-in').toBeGreaterThan(3);
    expect(await press(page)).toContain('Already matched');
  });
});
