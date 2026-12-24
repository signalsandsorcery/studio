import { execFile } from 'node:child_process';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { openPanel, SYNTH, tracks } from '../flows/studio-page';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { compose, heard, panel, play } from './tones';

/**
 * Generating is stopped: with Stop on the row, with the `sas` command, and by deleting the track. A server of our own
 * stands for the AI service. It thinks for ever, and sees whether a request was really cut off and whether another comes.
 */

const SAS = resolve(__dirname, '../../dist/cli/sas.js');
const notes = [{ pitch: 72, startBeat: 0, durationBeats: 16, start_qn: 0, dur_qn: 16, velocity: 100, vel: 100 }];
const answered = JSON.stringify({ id: 'a', object: 'chat.completion', created: 0, model: 'm', usage: {}, usage_info: {},
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ meta: { role: 'pads', key: 'C', mode: 'major', bars: 4, time_signature: '4/4', swing: 0 }, notes }) } }] });

test.describe('Generating is stopped', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');

  test('by the row, by the sas command, and by deleting the track; the request is cut off and the track keeps what it had', async ({ page, electronApp }, info) => {
    test.setTimeout(120_000);
    let asked = 0, cutOff = 0;
    let answer = (_: ServerResponse): void => undefined;
    const service = createServer((request, response) => {
      if (!request.url!.includes('chat')) { response.statusCode = 404; response.end('{}'); return; } // who is signed in, and how much is used
      asked += 1;
      response.on('close', () => { if (!response.writableEnded) cutOff += 1; });
      request.resume();
      answer(response);
    });
    await new Promise<void>(done => { service.listen(0, '127.0.0.1', done); });
    try {
      // What Studio asks of its AI service goes to this server, and to nobody else.
      await electronApp.evaluate((_, port) => {
        const real = globalThis.fetch;
        globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
          const { pathname } = new URL(input instanceof Request ? input.url : String(input));
          const { dispatcher: _own, ...rest } = (init ?? {}) as RequestInit & { dispatcher?: unknown };
          return real(`http://127.0.0.1:${port}${pathname}`, rest);
        }) as typeof fetch;
        process.env.CLERK_AUTH_TOKEN = 'stand-in';
      }, (service.address() as AddressInfo).port);
      const { sceneId, ids: [id] } = await compose(page, name => info.outputPath(name), [['synth', 480, 0.1]]);
      await openPanel(page, 'synths');
      const row = page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${id}"]`);
      const pitches = async (): Promise<string[]> => JSON.stringify(await panel(page, SYNTH, sceneId, 'readMidiNotes', id)).match(/"pitch":\d+/g) ?? [];
      const before = await pitches();
      expect(before).toEqual(['"pitch":60']);
      const generate = async (nth: number): Promise<void> => {
        await row.getByTestId('sdk-generate-button').click();
        await page.getByTestId('track-regenerate-confirm-confirm').click();
        await expect.poll(() => asked, { message: 'the service is asked' }).toBe(nth);
        await expect(row.getByTestId('sdk-stop-generating')).toBeVisible();
      };
      const asBefore = async (nth: number): Promise<void> => {
        await expect.poll(() => cutOff, { message: 'the service sees it', timeout: 3000 }).toBe(nth);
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
      expect(asked).toBe(2);

      // Nothing is left of the stops: the next one gets its notes, and they are heard.
      const wait = answer;
      answer = (response) => { response.setHeader('content-type', 'application/json'); response.end(answered); };
      await row.getByTestId('sdk-generate-button').click();
      await page.getByTestId('track-regenerate-confirm-confirm').click();
      await expect.poll(pitches, { timeout: 15_000 }).toEqual(['"pitch":72']);
      await expect(row.getByTestId('sdk-generate-button')).toBeEnabled();
      await row.getByTestId('sdk-mute-button').click(); // a new part comes muted
      await expect(row.getByTestId('sdk-mute-button')).toHaveAttribute('aria-pressed', 'false');
      await play(page);
      expect((await heard(page)).level, 'it is heard').toBeGreaterThan(-60);
      await play(page);

      answer = wait;
      [asked, cutOff] = [0, 0];
      await generate(1);
      await row.getByTestId('sdk-delete-button').click();
      await page.getByTestId('track-delete-confirm-confirm').click();
      await expect.poll(() => cutOff, { message: 'the service sees it' }).toBe(1);
      await expect.poll(() => tracks(page).then(all => all.length)).toBe(0);
      await expect(page.getByRole('status').filter({ hasText: /fail/i })).toHaveCount(0);
      expect(asked).toBe(1);
    } finally {
      service.closeAllConnections();
      service.close();
    }
  });
});
