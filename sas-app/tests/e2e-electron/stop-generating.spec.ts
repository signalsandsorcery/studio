import { execFile } from 'node:child_process';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Locator } from '@playwright/test';
import { apiReady, openPanel, SYNTH, tracks } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { allow, compose, heard, panel, play, tone, tool } from './tones';

/**
 * Generating is stopped: with Stop on the row, with the `sas` command, and by deleting the track. A server of our own
 * stands for the AI service. It thinks for ever, and sees whether a request was really cut off and whether another comes.
 */

const DRUMS = '@signalsandsorcery/drum-generator';
const SAS = path.resolve(__dirname, '../../dist/cli/sas.js');
const notes = [{ pitch: 72, startBeat: 0, durationBeats: 16, start_qn: 0, dur_qn: 16, velocity: 100, vel: 100 }];
const answered = JSON.stringify({ id: 'a', object: 'chat.completion', created: 0, model: 'm', usage: {}, usage_info: {},
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ meta: { role: 'pads', key: 'C', mode: 'major', bars: 4, time_signature: '4/4', swing: 0 }, notes }) } }] });

/** The service: it answers a request as `answer` says, and by itself never. */
async function aiService(app: ElectronApplication) {
  const seen = { asked: 0, cutOff: 0, answer: (_: ServerResponse): void => undefined };
  const server = createServer((request, response) => {
    if (!/chat|GenerateContent/.test(request.url!)) { response.statusCode = 404; response.end('{}'); return; } // who is signed in, and how much is used
    seen.asked += 1;
    response.on('close', () => { if (!response.writableEnded) seen.cutOff += 1; });
    request.resume();
    seen.answer(response);
  });
  await new Promise<void>(done => { server.listen(0, '127.0.0.1', done); });
  // What Studio asks of its AI service goes to this server, and to nobody else.
  await app.evaluate((_, port) => {
    const real = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(input instanceof Request ? input.url : String(input));
      const { dispatcher: _own, ...rest } = (init ?? {}) as RequestInit & { dispatcher?: unknown };
      return real(`http://127.0.0.1:${port}${pathname}`, rest);
    }) as typeof fetch;
    process.env.CLERK_AUTH_TOKEN = 'stand-in';
  }, (server.address() as AddressInfo).port);
  return { seen, end: (): void => { server.closeAllConnections(); server.close(); } };
}

test.describe('Generating is stopped', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('by the row, by the sas command, and by deleting the track; the request is cut off and the track keeps what it had', async ({ page, electronApp }, info) => {
    test.setTimeout(120_000);
    const { seen, end } = await aiService(electronApp);
    try {
      const { sceneId, ids: [id] } = await compose(page, name => info.outputPath(name), [['synth', 480, 0.1]]);
      await openPanel(page, 'synths');
      const row = page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${id}"]`);
      const pitches = async (): Promise<string[]> => JSON.stringify(await panel(page, SYNTH, sceneId, 'readMidiNotes', id)).match(/"pitch":\d+/g) ?? [];
      const before = await pitches();
      expect(before).toEqual(['"pitch":60']);
      const generate = async (nth: number): Promise<void> => {
        await row.getByTestId('sdk-generate-button').click();
        await page.getByTestId('track-regenerate-confirm-confirm').click();
        await expect.poll(() => seen.asked, { message: 'the service is seen.asked' }).toBe(nth);
        await expect(row.getByTestId('sdk-stop-generating')).toBeVisible();
      };
      const asBefore = async (nth: number): Promise<void> => {
        await expect.poll(() => seen.cutOff, { message: 'the service sees it', timeout: 3000 }).toBe(nth);
        await expect(row.getByTestId('sdk-generate-button')).toBeEnabled();
        await expect(row.getByTestId('sdk-stop-generating')).toHaveCount(0);
        expect(await pitches()).toEqual(before);
        await expect(page.getByRole('status').filter({ hasText: /fail/i })).toHaveCount(0);
      };
      await row.getByTestId('sdk-prompt-input').fill('steady keys');

      await generate(1);
      await row.getByTestId('sdk-stop-generating').click();
      await asBefore(1);

      await generate(2);
      const said = await new Promise<string>((done) => {
        execFile(process.execPath, [SAS, 'run', 'cancel_job', '-p', `trackId=${id}`], { env: { ...process.env, SAS_API_URL: `http://127.0.0.1:${process.env.SAS_API_PORT}` }, timeout: 20_000 },
          (error, out, err) => done(error ? `failed: ${out}${err}` : out));
      });
      expect(JSON.parse(said)).toMatchObject({ success: true, changes: { cancelled: { length: 1 } } });
      await asBefore(2);
      await page.waitForTimeout(2500); // another try would come after two seconds
      expect(seen.asked).toBe(2);

      // Nothing is left of the stops: the next one gets its notes, and they are heard.
      const wait = seen.answer;
      seen.answer = (response) => { response.setHeader('content-type', 'application/json'); response.end(answered); };
      await row.getByTestId('sdk-generate-button').click();
      await page.getByTestId('track-regenerate-confirm-confirm').click();
      await expect.poll(pitches, { timeout: 15_000 }).toEqual(['"pitch":72']);
      await expect(row.getByTestId('sdk-generate-button')).toBeEnabled();
      await expect(row.getByTestId('sdk-mute-button')).toHaveAttribute('aria-pressed', 'false');
      await play(page);
      expect((await heard(page)).level, 'it is heard').toBeGreaterThan(-60);
      await play(page);

      seen.answer = wait;
      Object.assign(seen, { asked: 0, cutOff: 0 });
      await generate(1);
      await row.getByTestId('sdk-delete-button').click();
      await page.getByTestId('track-delete-confirm-confirm').click();
      await expect.poll(() => seen.cutOff, { message: 'the service sees it' }).toBe(1);
      await expect.poll(() => tracks(page).then(all => all.length)).toBe(0);
      await expect(page.getByRole('status').filter({ hasText: /fail/i })).toHaveCount(0);
      expect(seen.asked).toBe(1);
    } finally {
      end();
    }
  });

  test('a part goes to the scene it was made for, also when the musician goes to another one meanwhile', async ({ page, electronApp }, info) => {
    const { seen, end } = await aiService(electronApp);
    try {
      const { sceneId, ids: [id] } = await compose(page, name => info.outputPath(name), [['synth', 480, 0.1]]);
      const { sceneId: other } = await tool(page, 'scene_create', { name: 'Other' });
      await openPanel(page, 'synths');
      const row = page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${id}"]`);
      let answer = (): void => undefined;
      seen.answer = (response) => { answer = () => { response.setHeader('content-type', 'application/json'); response.end(answered); }; };
      await row.getByTestId('sdk-prompt-input').fill('steady keys');
      await row.getByTestId('sdk-generate-button').click();
      await page.getByTestId('track-regenerate-confirm-confirm').click();
      await expect.poll(() => seen.asked).toBe(1);
      await tool(page, 'scene_activate', { sceneId: other });
      await expect(row).toHaveCount(0);
      answer();
      await expect.poll(async () => JSON.stringify(await panel(page, SYNTH, sceneId, 'readMidiNotes', id)), { timeout: 15_000 }).toContain('"pitch":72');
      await expect(page.getByRole('status').filter({ hasText: /fail/i })).toHaveCount(0);
    } finally {
      end();
    }
  });

  test('fills, a transition and the chat stop too: the request is cut off, nothing is added, and the next one can begin', async ({ page, electronApp }, info) => {
    test.setTimeout(150_000);
    const { seen, end } = await aiService(electronApp);
    /** Begins it, sees the service asked, stops it, sees the request cut off, and that none follows. */
    const stopped = async (what: string, begin: () => Promise<void>, stop: Locator): Promise<void> => {
      Object.assign(seen, { asked: 0, cutOff: 0 });
      await begin();
      await expect.poll(() => seen.asked, { message: `${what}: the service is asked`, timeout: 15_000 }).toBe(1);
      await stop.click();
      await expect.poll(() => seen.cutOff, { message: `${what}: the service sees it`, timeout: 3000 }).toBe(1);
      await expect(stop).toHaveCount(0);
      await page.waitForTimeout(2500); // another try, or the next of three, would come now
      expect(seen.asked, what).toBe(1);
      await expect(page.getByRole('status').filter({ hasText: /fail/i })).toHaveCount(0);
    };
    try {
      const { sceneId } = await compose(page, name => info.outputPath(name), [['synth', 480, 0.1]]);
      const kick = async (scene: string): Promise<void> => {
        const { id } = await panel(page, DRUMS, scene, 'createTrack', { name: 'Kick', role: 'kicks' }) as { id: string };
        await panel(page, DRUMS, scene, 'writeMidiClip', id, { notes: [0, 4, 8, 12].map(startBeat => ({ pitch: 60, startBeat, durationBeats: 1, velocity: 100 })) });
      };
      await kick(sceneId);
      // The drum panel shows its tracks once there are drum samples: a folder of one's own.
      await allow(electronApp);
      const own = path.join(info.outputPath('drums'), 'Kick');
      mkdirSync(own, { recursive: true });
      writeFileSync(path.join(own, 'Kick 01.wav'), tone(100 + Date.now() % 900, 0.1, 1)); // a sound that is not there yet
      const scan = await tool(page, 'user_sample_scan', { sourcePath: path.dirname(own), kind: 'drums' }) as { scanId: string; groups: { sourceFolder: string; suggestedRole: string }[] };
      await tool(page, 'user_sample_import', { scanId: scan.scanId, packName: `One kick ${Date.now()}`, folderRoles: { [scan.groups[0]!.sourceFolder]: scan.groups[0]!.suggestedRole } });
      await page.reload();
      await apiReady(page);
      await openPanel(page, 'drums');
      const drums = page.getByTestId('drum-section');
      const before = await panel(page, DRUMS, sceneId, 'listSceneTracks');
      for (let i = 0; i < 2; i += 1) await stopped('fills', () => page.getByTestId('drum-fills-cta').click(), drums.getByTestId('sdk-stop-generating'));
      expect(await panel(page, DRUMS, sceneId, 'listSceneTracks')).toEqual(before);

      const chorus = String((await tool(page, 'scene_create', { name: 'Chorus' })).sceneId);
      await kick(chorus);
      const across = String((await tool(page, 'create_transition_scene', { fromScene: 'Mix', toScene: 'Chorus', barLength: 4 })).sceneId);
      await tool(page, 'scene_activate', { sceneId: across });
      await page.reload();
      await apiReady(page);
      await openPanel(page, 'drums');
      await page.getByTestId('accordion-section-drums').getByRole('button', { name: /⇄ Tracks/ }).click();
      const designer = page.locator('[data-testid$="transition-designer-box"]:visible');
      await stopped('a transition', () => designer.locator('[data-testid$="transition-designer-create-0"]').click(), designer.getByTestId('sdk-stop-generating'));
      expect(await panel(page, DRUMS, across, 'listSceneTracks')).toEqual([]);

      expect(await page.evaluate(() => (window as unknown as { electronAPI: { pluginManager: { setEnabled(id: string, on: boolean): Promise<{ success: boolean }> } } })
        .electronAPI.pluginManager.setEnabled('@signalsandsorcery/chat-panel', true))).toMatchObject({ success: true });
      await page.getByRole('button', { name: /^Chat — / }).click();
      const chat = page.getByTestId('chat-panel');
      await chat.getByRole('textbox').fill('write a bridge');
      await stopped('the chat', () => chat.getByRole('textbox').press('Enter'), chat.getByTestId('chat-stop-button'));
      await expect(chat.getByRole('textbox')).toBeEnabled();
    } finally {
      end();
    }
  });
});
