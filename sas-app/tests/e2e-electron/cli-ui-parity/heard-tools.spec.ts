/**
 * The agent tools that start, stop or set what is heard, judged by the sound: the level at the output while they work,
 * the length and pitch of a render, and for the output's own effects the list on the page.
 */
import * as fs from 'node:fs';
import * as net from 'node:net';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { expect, test } from './_harness';
import type { ToolResult } from '../fixtures/http-helper';
import { compose, master, PARTS, pitchOf, tone, tool } from '../tones';

const SILENCE_DB = -60;
/** Four bars at 120 BPM, and some time around it. */
const LOOP_MS = 12_000;
const done = (reply: ToolResult): ToolResult => {
  expect(reply, `${reply.action}: ${reply.message}`).toMatchObject({ success: true });
  return reply;
};
/** A read empties the meter, so one low read says nothing: sound is one read with a level, silence is none for a while. */
const heard = (page: Page, what: string, timeout = 5_000) => expect.poll(() => master(page), { message: what, timeout, intervals: [20] }).toBeGreaterThan(SILENCE_DB);
const silent = async (page: Page, what: string, timeout = 5_000) => {
  await expect(async () => {
    for (const until = Date.now() + 500; Date.now() < until;) expect(await master(page), what).toBeLessThanOrEqual(SILENCE_DB);
  }).toPass({ timeout });
};
const playing = (page: Page) => page.evaluate(async () => (await window.electronAPI.deck.getState('loop-a')).data?.state?.isPlaying === true);
const fileOf = (reply: Record<string, unknown>) => fileURLToPath((reply.audio as { url: string }).url);
/** Seconds of a scene's render, from the file itself. */
const seconds = async (page: Page, sceneId: string): Promise<number> => {
  const b = fs.readFileSync(fileOf(await tool(page, 'sas_render_preview', { sceneId, refresh: true, nonce: Math.random() })));
  const chunk = (id: string) => { let at = 12; while (b.toString('latin1', at, at + 4) !== id) at += 8 + b.readUInt32LE(at + 4) + (b.readUInt32LE(at + 4) % 2); return at + 8; };
  return b.readUInt32LE(chunk('data') - 4) / b.readUInt32LE(chunk('fmt ') + 8);
};
/** One call straight to the engine: this profile's app scans no plugins, and no tool reads the launcher's setting back. */
const engine = (method: string): Promise<any> => new Promise((ok, no) => {
  const socket = net.connect(Number(process.env.SAS_AUDIO_ENGINE_PORT), '127.0.0.1');
  let text = '';
  socket.on('connect', () => socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 77, method, params: {} })}\n`));
  socket.on('error', no);
  socket.setTimeout(60_000, () => { socket.destroy(); no(new Error(`${method}: no answer`)); });
  socket.on('data', (data) => {
    text += data;
    const lines = text.split('\n');
    text = lines.pop()!;
    const answer = lines.map((line) => JSON.parse(line)).find((message) => message.id === 77);
    if (!answer) return;
    socket.destroy();
    if (answer.error) no(new Error(`${method}: ${answer.error.message}`)); else ok(answer.result);
  });
});

test.describe('CLI ↔ UI parity · what is heard', () => {
  test('the deck tools start, stop, silence and change the scene that is heard', async ({ cli, page }, info) => {
    const { sceneId } = await compose(page, (name) => info.outputPath(name), PARTS.slice(0, 1));
    done(await cli.execute('scene_create', { name: 'Empty' }));
    done(await cli.execute('deck_load_scene', { scene: 'Mix' }));
    await silent(page, 'nothing plays yet');

    done(await cli.execute('deck_play', { deckId: 'loop-a' }));
    await heard(page, 'deck_play');
    done(await cli.execute('deck_set_mute', { deckId: 'loop-a', muted: true }));
    await silent(page, 'deck_set_mute');
    expect(await playing(page), 'a muted deck plays on').toBe(true);
    done(await cli.execute('deck_set_mute', { deckId: 'loop-a', muted: false }));
    await heard(page, 'the deck is unmuted');

    done(await cli.execute('deck_load_scene', { scene: 'Empty' }));
    await silent(page, 'deck_load_scene: a scene with no tracks', LOOP_MS); // the change comes when the four bars end
    done(await cli.execute('deck_load_scene', { scene: 'Mix' }));
    await expect(page.locator(`[data-testid$="-scene"][data-scene-id="${sceneId}"]`).first()).toHaveAttribute('data-active', 'true');
    if (!(await playing(page))) done(await cli.execute('deck_play', { deckId: 'loop-a' }));
    await heard(page, 'deck_load_scene: the scene with the tone', LOOP_MS);

    done(await cli.execute('deck_stop', { deckId: 'loop-a' }));
    await silent(page, 'deck_stop');
    done(await cli.execute('deck_play', { deckId: 'loop-a' }));
    await heard(page, 'played again');
    done(await cli.execute('deck_stop_all'));
    await silent(page, 'deck_stop_all');

    // The deck plays the project's own scenes, so there is no copy to unload: the call says so, and the music goes on.
    done(await cli.execute('deck_play', { deckId: 'loop-a' }));
    await heard(page, 'played for the unload');
    expect(done(await cli.execute('deck_unload', { deck: 'loop-a' })).changes).toEqual({ deckId: 'loop-a', count: 0 });
    await heard(page, 'deck_unload');

    // The engine keeps the launcher's quantisation and gives it back; nothing plays by it.
    done(await cli.execute('clip_launcher_set_quantisation', { type: 'fourBar' }));
    expect(await engine('clipLauncher.getQuantisation')).toEqual({ quantisation: 'fourBar' });
    // A change of the launcher's switch stops what plays; the value it has already changes nothing.
    done(await cli.execute('clip_launcher_set_enabled', { enabled: false }));
    await heard(page, 'the launcher was off already');
    done(await cli.execute('clip_launcher_set_enabled', { enabled: true }));
    await silent(page, 'clip_launcher_set_enabled');
    expect(await playing(page)).toBe(false);
  });

  test('the deck\'s tempo and loop length are the length of what is heard', async ({ cli, page, app }, info) => {
    const { sceneId } = await compose(page, (name) => info.outputPath(name), PARTS.slice(0, 1));
    // The tempo is locked while a project has two scenes: the empty one a new project starts with goes.
    for (const scene of await app.scenes.all().all()) {
      const id = await scene.getAttribute('data-scene-id');
      if (id !== sceneId) expect(await page.evaluate((other) => window.electronAPI.projectBinding.deleteScene(other!), id)).toMatchObject({ success: true });
    }
    const lasts = async (bars: number, bpm: number) => expect(Math.abs(await seconds(page, sceneId) - (bars * 240) / bpm), `${bars} bars at ${bpm}`).toBeLessThan(0.05);
    await lasts(4, 120);
    done(await cli.execute('deck_set_bpm', { deck: 'loop-a', bpm: 100 }));
    await lasts(4, 100);
    await expect.poll(() => app.transport.bpm()).toBe(100);
    done(await cli.execute('deck_set_global_bpm', { bpm: 150 }));
    await lasts(4, 150);
    await expect.poll(() => app.transport.bpm()).toBe(150);
    done(await cli.execute('deck_set_loop_bars', { deck: 'loop-a', bars: 8 }));
    await lasts(8, 150);
  });

  test('a file is heard until its preview is stopped, and an audition renders the scene or the one track', async ({ cli, page }, info) => {
    const { ids: [synth, bass] } = await compose(page, (name) => info.outputPath(name), PARTS);
    const file = info.outputPath('try.wav');
    fs.writeFileSync(file, tone(240, 0.1));
    await silent(page, 'nothing plays yet');
    done(await cli.execute('sample_preview', { path: file }));
    await heard(page, 'sample_preview');
    done(await cli.execute('sample_preview_stop'));
    await silent(page, 'sample_preview_stop');

    const pitch = async (params: Record<string, unknown>) => pitchOf(fileOf(done(await cli.execute('sas_audition', { ...params, refresh: true })).changes!));
    const [high, low] = [await pitch({ trackId: synth }), await pitch({ trackId: bass })];
    expect(Math.abs(high - PARTS[0][1]), `the synth's tone: ${high}`).toBeLessThanOrEqual(2);
    expect(Math.abs(low - PARTS[1][1]), `the bass's tone: ${low}`).toBeLessThanOrEqual(2);
    expect(Math.abs(await pitch({}) - PARTS[0][1]), 'the scene: the louder tone').toBeLessThanOrEqual(2);
  });

  test('an effect on the output is added, set aside, moved and removed, and the page lists it', async ({ cli, page }) => {
    test.setTimeout(120_000);
    const name = 'Surge XT Effects';
    test.skip(!(await engine('plugin.scan') as Array<{ name: string }>).some((one) => one.name === name), `${name} is not installed on this computer`);
    await page.getByTestId('master-fx-toggle').click();
    const chips = page.locator('[data-testid^="master-fx-chip-"]');
    await expect(chips).toHaveCount(0);
    done(await cli.execute('master_monitor_set_fx', { action: 'add', pluginId: name }));
    await expect(chips).toHaveCount(1);
    await expect(chips.first()).toContainText(name);
    done(await cli.execute('master_monitor_set_fx', { action: 'add', pluginId: name }));
    await expect(chips).toHaveCount(2);
    done(await cli.execute('master_monitor_set_fx', { action: 'bypass', index: 0, enabled: false }));
    const off = page.locator('[data-testid^="master-fx-bypass-"]');
    await expect(off.nth(0)).toHaveAttribute('title', `Enable ${name}`);
    await expect(off.nth(1)).toHaveAttribute('title', `Bypass ${name}`);
    done(await cli.execute('master_monitor_set_fx', { action: 'move', index: 0, toIndex: 1 }));
    await expect(off.nth(0)).toHaveAttribute('title', `Bypass ${name}`);
    await expect(off.nth(1)).toHaveAttribute('title', `Enable ${name}`);
    done(await cli.execute('master_monitor_set_fx', { action: 'remove', index: 1 }));
    await expect(chips).toHaveCount(1);
    done(await cli.execute('master_monitor_set_fx', { action: 'remove', index: 0 }));
    await expect(chips).toHaveCount(0);
  });
});
