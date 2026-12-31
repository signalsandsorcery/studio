/**
 * Verifies Web starter packs (drums, instruments, loops) in Settings -> Sample Library:
 * - Zero audio bundle fetches occur before clicking Download
 * - Downloading Loops fetches ONLY the Loops bundle and registers starter loops in getSamples()
 * - Downloading Drums fetches ONLY the Drums bundle and marks it Installed
 * - Removing Loops removes it and clears the starter loop from getSamples()
 * - Zero console/page errors
 */
import { createHash } from 'node:crypto';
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

test('web-starter-packs: opt-in download and removal of drums, instruments, and loops @web', async ({ page }) => {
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
      baseUrl: '/studio/sampler/',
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
      baseUrl: '/studio/sampler/',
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
      baseUrl: '/studio/sampler/',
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

  await page.route('**/studio/sampler/packs.json', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(packsJson) });
  });
  await page.route('**/studio/sampler/*.wav', async (route) => {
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
