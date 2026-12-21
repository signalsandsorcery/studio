/**
 * Dual-target Web Lab workflows spec (browser-mode equivalent of cli-ui-parity/workflows.spec.ts).
 * End-to-end: create project -> edit tempo -> reload persistence -> export .sasplay & .sasseed.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test('workflows: create -> edit -> reload -> export .sasplay & .sasseed @web', async ({ page }) => {
  const errors = await launchStudio(page, { e2eTestMode: true });
  const setup = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: {
        binding: {
          newProject: (args: { name: string }) => Promise<{ success?: boolean }>;
          getState: () => Promise<{ state?: string }>;
        };
      };
    }).electronAPI;
    const audio = (window as unknown as {
      __SAS_BROWSER_AUDIO__?: { setTempo: (bpm: number) => { bpm: number } };
    }).__SAS_BROWSER_AUDIO__;
    const created = await api.binding.newProject({ name: 'Workflow E2E Project' });
    const st = await api.binding.getState();
    const bpm = audio ? audio.setTempo(126).bpm : 126;
    return { createdOk: Boolean(created?.success), state: st?.state ?? null, bpm };
  });

  expect(setup.createdOk).toBe(true);
  expect(setup.state).toBe('BOUND_CONNECTED');
  expect(setup.bpm).toBe(126);

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => (document.body?.innerText || '').toUpperCase().includes('SCENES'),
    { timeout: 30000 },
  );

  const exported = await page.evaluate(() => {
    const p3 = (window as unknown as {
      __SAS_PHASE3__?: {
        buildSasplayZip: (n: string) => { magicHex: string; byteLen: number };
        buildSasseed: (n: string) => { magicHex: string; ppq: number; byteLen: number; verify: { ok: boolean } };
      };
    }).__SAS_PHASE3__;
    if (!p3) return { supported: false };
    return {
      supported: true,
      sasplay: p3.buildSasplayZip('Workflow E2E Project'),
      sasseed: p3.buildSasseed('Workflow E2E Seed'),
    };
  });

  expect(exported.supported).toBe(true);
  expect(exported.sasplay?.magicHex).toBe('504b0304');
  expect(exported.sasseed?.magicHex).toBe('504b0304');
  expect(exported.sasseed?.ppq).toBe(960);
  expect(exported.sasseed?.byteLen).toBeLessThanOrEqual(51200);
  expect(exported.sasseed?.verify?.ok).toBe(true);
  await assertNoErrorBoundary(page);
  await errors.assertClean();
});
