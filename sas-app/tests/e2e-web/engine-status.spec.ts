/**
 * Web engine status is read from the engine (browserConnectionStatus), and start/restart report what happened:
 * success only when the engine runs afterwards.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

type Setup = {
  checkAudioEngine: () => Promise<Record<string, unknown>>;
  startAudioEngine: () => Promise<Record<string, unknown>>;
  restartAudioEngine: () => Promise<Record<string, unknown>>;
};

test('engine-status: a working Web engine is running, and restart reopens it @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const r = await page.evaluate(async () => {
    const setup = (window as unknown as { electronAPI: { setup: Setup } }).electronAPI.setup;
    return { check: await setup.checkAudioEngine(), restart: await setup.restartAudioEngine(), after: await setup.checkAudioEngine() };
  });
  expect(r.check).toMatchObject({ status: 'running', running: true });
  expect(r.restart).toMatchObject({ success: true, status: 'running' });
  expect(r.after).toMatchObject({ status: 'running', running: true });
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});

test('engine-status: with no Web Audio the status says error and start does not claim success @web', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    delete w.AudioContext;
    delete w.webkitAudioContext;
  });
  const errors = await launchStudio(page, { e2eTestMode: true });
  const r = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: { setup: Setup; connection: { status: () => Promise<Record<string, unknown>> } };
    }).electronAPI;
    return {
      check: await api.setup.checkAudioEngine(),
      start: await api.setup.startAudioEngine(),
      restart: await api.setup.restartAudioEngine(),
      connection: await api.connection.status(),
    };
  });
  expect(r.check).toMatchObject({ status: 'error', running: false, error: expect.stringMatching(/Web Audio/) });
  expect(r.start).toMatchObject({ success: false, status: 'error', error: expect.stringMatching(/Web Audio/) });
  expect(r.restart).toMatchObject({ success: false, status: 'error' });
  expect(r.connection).toMatchObject({ engine: 'error' });
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
