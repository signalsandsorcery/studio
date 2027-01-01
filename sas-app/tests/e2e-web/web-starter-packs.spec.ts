/**
 * Verifies Web starter packs (drums, instruments, loops) in Settings -> Sample Library:
 * - Zero audio bundle fetches occur before clicking Download
 * - Downloading Loops fetches ONLY the Loops bundle and registers starter loops in getSamples()
 * - Downloading Drums fetches ONLY the Drums bundle and marks it Installed
 * - Removing Loops removes it and clears the starter loop from getSamples()
 * - On a phone every button is big enough for a finger, and a tap downloads and removes a pack
 * - When the list does not arrive, the page says so, and Try again brings it, on the narrowest phone too
 * - Zero console/page errors
 */
import { createHash } from 'node:crypto';
import type { Page } from '@playwright/test';
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

function makeMinimalWav(sampleCount = 64, sampleRate = 48000): Buffer {
  const dataSize = sampleCount * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

const sha256 = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');

/** Three small packs in place of the real ones. Gives the list of the bundles that were asked for. */
async function servePacks(page: Page): Promise<string[]> {
  const drumWav = makeMinimalWav(32);
  const instWav = makeMinimalWav(48);
  const loopWav = makeMinimalWav(64);
  const requestedBundles: string[] = [];

  const packsJson = [
    {
      packId: 'starter-drums-test',
      category: 'drums',
      format: 'wav',
      byteSize: drumWav.byteLength,
      sha256: sha256(drumWav),
      baseUrl: '/lab/sampler/',
      version: '1',
      displayName: 'Starter Drums',
      description: 'Kick and snare starter hits.',
      slices: { 'kick-1': { offsetBytes: 0, lengthBytes: drumWav.byteLength, label: 'kick' } },
    },
    {
      packId: 'starter-keys-test',
      category: 'instruments',
      format: 'wav',
      byteSize: instWav.byteLength,
      sha256: sha256(instWav),
      baseUrl: '/lab/sampler/',
      version: '1',
      displayName: 'Starter Keys',
      description: 'Starter keyboard zones.',
      notes: { c4: { offsetBytes: 0, lengthBytes: instWav.byteLength, rootMidi: 60, label: 'keys' } },
    },
    {
      packId: 'starter-loops-test',
      category: 'loops',
      format: 'wav',
      byteSize: loopWav.byteLength,
      sha256: sha256(loopWav),
      baseUrl: '/lab/sampler/',
      version: '1',
      displayName: 'Starter Loops',
      description: 'Starter beat loop.',
      slices: { 'beat-1': { offsetBytes: 0, lengthBytes: loopWav.byteLength, label: 'Warm Groove', bpm: 120 } },
    },
  ];

  const bundles: Record<string, Buffer> = {
    'starter-drums-test.wav': drumWav,
    'starter-keys-test.wav': instWav,
    'starter-loops-test.wav': loopWav,
  };

  await page.route('**/lab/sampler/packs.json', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(packsJson) });
  });
  await page.route('**/lab/sampler/*.wav', async (route) => {
    const file = route.request().url().split('/').pop() ?? '';
    requestedBundles.push(file);
    const body = bundles[file];
    if (!body) {
      await route.fulfill({ status: 404, body: 'Not found' });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'audio/wav',
      headers: { 'Content-Length': String(body.byteLength) },
      body,
    });
  });
  return requestedBundles;
}

test('web-starter-packs: opt-in download and removal of drums, instruments, and loops @web', async ({ page }) => {
  const requestedBundles = await servePacks(page);
  const errors = await launchStudio(page, { e2eTestMode: true });
  await page.getByRole('button', { name: 'Settings', exact: true }).first().click();
  await page.getByRole('button', { name: 'Sample Library' }).click();

  await expect(page.getByTestId('web-starter-packs-section')).toBeVisible();
  await expect(page.getByTestId('web-starter-pack-starter-drums-test')).toBeVisible();
  await expect(page.getByTestId('web-starter-pack-starter-keys-test')).toBeVisible();
  await expect(page.getByTestId('web-starter-pack-starter-loops-test')).toBeVisible();

  // Nothing downloads by itself.
  expect(requestedBundles).toEqual([]);

  // Download ONLY the Loops starter pack.
  await page.getByTestId('web-starter-pack-download-starter-loops-test').click();
  await expect(page.getByTestId('web-starter-pack-remove-starter-loops-test')).toBeVisible();
  expect(requestedBundles).toEqual(['starter-loops-test.wav']);

  const loopsAfterInstall = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: { pluginHost: { invoke(plugin: string, method: string, args: unknown[]): Promise<Array<{ id: string; filename: string; bpm: number | null }>> } };
    }).electronAPI;
    return api.pluginHost.invoke('@signalsandsorcery/loops', 'getSamples', []);
  });
  expect(loopsAfterInstall.some((s) => s.id === 'web-starter:starter-loops-test:beat-1' && s.bpm === 120)).toBe(true);

  // Download Drums only.
  await page.getByTestId('web-starter-pack-download-starter-drums-test').click();
  await expect(page.getByTestId('web-starter-pack-remove-starter-drums-test')).toBeVisible();
  expect(requestedBundles).toEqual(['starter-loops-test.wav', 'starter-drums-test.wav']);

  // Remove Loops and verify starter loop is gone.
  await page.getByTestId('web-starter-pack-remove-starter-loops-test').click();
  await expect(page.getByTestId('web-starter-pack-download-starter-loops-test')).toBeVisible();
  const loopsAfterRemove = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: { pluginHost: { invoke(plugin: string, method: string, args: unknown[]): Promise<Array<{ id: string }>> } };
    }).electronAPI;
    return api.pluginHost.invoke('@signalsandsorcery/loops', 'getSamples', []);
  });
  expect(loopsAfterRemove.some((s) => s.id === 'web-starter:starter-loops-test:beat-1')).toBe(false);

  await assertNoErrorBoundary(page);
  await errors.assertClean();
});

test('web-starter-packs: on a phone, by touch @web', async ({ browser, webLabUrl }) => {
  const context = await browser.newContext({ baseURL: webLabUrl, viewport: { width: 360, height: 800 }, hasTouch: true });
  const page = await context.newPage();
  const requestedBundles = await servePacks(page);
  const errors = await launchStudio(page, { viewport: { width: 360, height: 800 }, e2eTestMode: true });
  await page.getByRole('button', { name: 'Settings', exact: true }).first().click();
  await page.getByRole('button', { name: 'Sample Library' }).click();
  const section = page.getByTestId('web-starter-packs-section');
  await expect(section.getByRole('button')).toHaveCount(3);

  for (const name of ['Starter Drums', 'Starter Keys', 'Starter Loops']) {
    const button = section.getByRole('button', { name: `Download ${name}` });
    await button.scrollIntoViewIfNeeded();
    const box = await button.boundingBox();
    expect(box!.height, name).toBeGreaterThanOrEqual(36);
    expect(box!.x + box!.width, name).toBeLessThanOrEqual(360);
  }
  expect(await section.evaluate((one) => one.scrollWidth - one.clientWidth)).toBe(0);
  expect(requestedBundles).toEqual([]);

  const tap = async (name: string): Promise<void> => {
    const button = section.getByRole('button', { name });
    await button.scrollIntoViewIfNeeded();
    const box = await button.boundingBox();
    await page.touchscreen.tap(box!.x + box!.width / 2, box!.y + box!.height / 2);
  };
  await tap('Download Starter Keys');
  const remove = section.getByRole('button', { name: 'Remove Starter Keys' });
  await expect(remove).toBeVisible();
  expect(requestedBundles).toEqual(['starter-keys-test.wav']);
  expect((await remove.boundingBox())!.height).toBeGreaterThanOrEqual(36);
  await tap('Remove Starter Keys');
  await expect(section.getByRole('button', { name: 'Download Starter Keys' })).toBeVisible();

  await assertNoErrorBoundary(page);
  await errors.assertClean();
  await context.close();
});

test('web-starter-packs: a list that did not arrive is asked for again @web', async ({ browser, webLabUrl }) => {
  const context = await browser.newContext({ baseURL: webLabUrl, viewport: { width: 320, height: 640 }, hasTouch: true });
  const page = await context.newPage();
  await servePacks(page);
  let down = true;
  await page.route('**/lab/sampler/packs.json', (route) => (down ? route.fulfill({ status: 503, body: '' }) : route.fallback()));
  await launchStudio(page, { viewport: { width: 320, height: 640 }, e2eTestMode: true });
  await page.getByRole('button', { name: 'Settings', exact: true }).first().click();
  await page.getByRole('button', { name: 'Sample Library' }).click();
  const section = page.getByTestId('web-starter-packs-section');
  await expect(section.getByRole('alert')).toHaveText('The list of starter packs did not arrive. Check your connection and try again.');
  await expect(page.getByTestId('web-starter-packs-empty')).toHaveCount(0);

  const again = section.getByRole('button', { name: 'Try again' });
  await again.scrollIntoViewIfNeeded();
  const box = await again.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(36);
  expect(box!.x + box!.width).toBeLessThanOrEqual(320);
  down = false;
  await page.touchscreen.tap(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await expect(section.getByRole('button')).toHaveCount(3);
  await expect(section.getByRole('alert')).toHaveCount(0);
  // The words have room: the button stands below them here.
  const words = await section.getByText('Drum', { exact: false }).last().boundingBox();
  expect(words!.width).toBeGreaterThanOrEqual(140);
  expect(await section.evaluate((one) => one.scrollWidth - one.clientWidth)).toBe(0);

  await assertNoErrorBoundary(page);
  await context.close();
});
