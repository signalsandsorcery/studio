/**
 * Verifies Simulacrum default + Surge XT WASM opt-in switching, preset mapping, real WASM audio
 * synthesis inside Chrome, and the expanded role-grouped Web drum library.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { assertNoErrorBoundary, launchStudio } from './helpers/studio-harness';

test.describe('Surge XT WASM switching & expanded Web drum library', () => {
  test('Simulacrum defaults while Surge XT switches cleanly via preset browser, renders non-silent WASM PCM, and drum packs serve 20+ samples per core role', async ({ page }) => {
    const errors = await launchStudio(page, {
      viewport: { width: 1280, height: 800 },
      e2eTestMode: true,
    });

    // 1. Check expanded drum library served at /lab/sampler/packs.json (with /studio fallback)
    const drumSummary = await page.evaluate(async () => {
      const resp = await fetch('/lab/sampler/packs.json').catch(() => fetch('/studio/sampler/packs.json'));
      if (!resp.ok) throw new Error(`packs.json HTTP ${resp.status}`);
      const packs = (await resp.json()) as Array<{
        packId: string;
        category: string;
        byteSize: number;
        slices?: Record<string, { label?: string }>;
      }>;
      const roleCounts: Record<string, number> = {};
      let maxBytes = 0;
      let totalSlices = 0;
      for (const p of packs) {
        if (p.byteSize > maxBytes) maxBytes = p.byteSize;
        for (const s of Object.values(p.slices ?? {})) {
          totalSlices++;
          const label = s.label ?? 'unknown';
          roleCounts[label] = (roleCounts[label] ?? 0) + 1;
        }
      }
      return { packCount: packs.length, maxBytes, totalSlices, roleCounts };
    });

    expect(drumSummary.packCount).toBeGreaterThanOrEqual(6);
    expect(drumSummary.maxBytes).toBeLessThanOrEqual(12 * 1024 * 1024);
    expect(drumSummary.totalSlices).toBeGreaterThanOrEqual(300);
    expect(drumSummary.roleCounts.kick).toBeGreaterThanOrEqual(20);
    expect(drumSummary.roleCounts['snare-standard']).toBeGreaterThanOrEqual(20);
    expect(drumSummary.roleCounts['hat-closed']).toBeGreaterThanOrEqual(20);
    expect(drumSummary.roleCounts.clap).toBeGreaterThanOrEqual(15);

    // 2. Confirm shim exposes Simulacrum as default instrument and Surge XT as switchable secondary WASM synth
    const hostInfo = await page.evaluate(async () => {
      const invoke = window.electronAPI!.pluginHost!.invoke;
      const instruments = await invoke('@signalsandsorcery/synth-generator', 'getAvailableInstruments', [], null);
      const categories = await invoke('@signalsandsorcery/synth-generator', 'getPresetCategories', ['Surge XT'], null);
      const presets = await invoke('@signalsandsorcery/synth-generator', 'getPluginPresets', ['Basses', null, 'Surge XT'], null);
      return { instruments, categories, bassCount: Array.isArray(presets) ? presets.length : 0 };
    });
    expect((hostInfo.instruments as Array<{ isDefault?: boolean; name?: string }>)[0]).toEqual(
      expect.objectContaining({ id: 'simulacrum-wasm', name: 'Simulacrum', isDefault: true, format: 'wasm' }),
    );
    expect(hostInfo.instruments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'Surge XT', name: 'Surge XT', isDefault: false, format: 'wasm' }),
      ]),
    );
    expect(hostInfo.categories).toEqual(
      expect.arrayContaining(['Basses', 'Leads', 'Pads', 'Plucks', 'Polysynths']),
    );
    expect(hostInfo.bassCount).toBeGreaterThanOrEqual(50);

    // 3. Create a contract, add a Synth track, switch it to Surge XT, and open the preset browser modal
    const contractInput = page.getByTestId('contract-description-input');
    await contractInput.fill('4 bars minor synthwave 118 bpm');
    await page.getByTestId('contract-description-submit').click();
    await expect(page.getByTestId('chord-display')).toBeVisible({ timeout: 30000 });

    const synthSection = page.getByTestId('accordion-section-synths');
    await synthSection.getByTestId('add-synth-track-button').first().click();
    await expect(synthSection.getByTestId('sdk-track-row-wrapper')).toHaveCount(1, { timeout: 10000 });

    await page.evaluate(async () => {
      const invoke = window.electronAPI!.pluginHost!.invoke;
      const tracks = (await invoke('@signalsandsorcery/synth-generator', 'getSceneTracks', [], null)) as Array<{ id: string }>;
      if (!tracks.length) throw new Error('expected synth track');
      await invoke('@signalsandsorcery/synth-generator', 'setTrackInstrument', [tracks[0].id, 'Surge XT'], null);
      await invoke('@signalsandsorcery/synth-generator', 'showInstrumentEditor', [tracks[0].id], null);
    });

    await expect(synthSection.getByTestId('web-synth-category-browser')).toBeVisible({ timeout: 10000 });
    await expect(synthSection.getByTestId('web-synth-engine-label')).toHaveText('Surge XT', { timeout: 10000 });
    const select = synthSection.getByTestId('web-synth-preset-select');
    await expect(select).toBeVisible();
    const initialValue = await select.inputValue();
    expect(initialValue.startsWith('surge:')).toBe(true);

    const optGroupLabels = await select.locator('optgroup').evaluateAll((els) =>
      els.map((el) => el.getAttribute('label')),
    );
    expect(optGroupLabels[0]).toBe('LEADS');

    // Preview invokes Surge XT AudioWorklet loudly (throws if worklet fails to load/init)
    const previewRes = await page.evaluate(async (presetId) => {
      const invoke = window.electronAPI!.pluginHost!.invoke;
      return invoke('@signalsandsorcery/synth-generator', 'previewPreset', [presetId], null);
    }, initialValue);
    expect(previewRes).toEqual({ success: true, presetId: initialValue });

    // UI Preview button also works cleanly
    await synthSection.getByTestId('web-synth-preset-preview').click();
    await page.waitForTimeout(300);

    // Shuffle picks a different Surge XT factory preset in Leads/Polysynths
    const shuffleRes = await page.evaluate(async () => {
      const invoke = window.electronAPI!.pluginHost!.invoke;
      const tracks = (await invoke('@signalsandsorcery/synth-generator', 'getSceneTracks', [], null)) as Array<{ id: string }>;
      if (!tracks.length) throw new Error('expected synth track');
      return invoke('@signalsandsorcery/synth-generator', 'shufflePreset', [tracks[0].id, []], null) as Promise<{
        presetName: string;
        presetCategory: string;
      }>;
    });
    expect(['Leads', 'Polysynths']).toContain(shuffleRes.presetCategory);
    expect(shuffleRes.presetName.length).toBeGreaterThan(0);
    const shuffledValue = await select.inputValue();
    expect(shuffledValue.startsWith('surge:')).toBe(true);
    expect(shuffledValue).not.toBe(initialValue);

    // 4. Directly verify Surge XT WASM produces non-silent finite stereo PCM in Chrome
    const audioStats = await page.evaluate(async () => {
      const mjsUrl = '/lab/surge/plugins/surge_headless.mjs';
      const ns = (await import(/* @vite-ignore */ mjsUrl)) as {
        default: (opts: unknown) => Promise<{
          HEAPU8: Uint8Array;
          HEAPF32: Float32Array;
          _wasm_synth_create(sr: number): number;
          _wasm_synth_destroy(h: number): void;
          _wasm_synth_load_preset(h: number, ptr: number, len: number): number;
          _wasm_synth_midi_event(h: number, st: number, d1: number, d2: number): void;
          _wasm_synth_process_32(h: number, l: number, r: number): void;
          _wasm_synth_set_polyphony(h: number, n: number): void;
          _malloc(n: number): number;
          _free(p: number): void;
        }>;
      };
      const [wasmBuf, fxpBuf] = await Promise.all([
        fetch('/lab/surge/plugins/surge_headless.wasm').then((r) => r.arrayBuffer()),
        fetch('/lab/surge/patches/patches_factory/Leads/Asymptote.fxp').then((r) => r.arrayBuffer()),
      ]);
      const wasmMod = await WebAssembly.compile(wasmBuf);
      const mod = await ns.default({
        instantiateWasm(
          imports: WebAssembly.Imports,
          done: (inst: WebAssembly.Instance, m: WebAssembly.Module) => void,
        ) {
          const inst = new WebAssembly.Instance(wasmMod, imports);
          done(inst, wasmMod);
          return inst.exports;
        },
      });
      const h = mod._wasm_synth_create(48000);
      if (!h) throw new Error('wasm_synth_create failed');
      mod._wasm_synth_set_polyphony(h, 8);
      const fxp = new Uint8Array(fxpBuf);
      const pPtr = mod._malloc(fxp.length);
      mod.HEAPU8.set(fxp, pPtr);
      const loaded = mod._wasm_synth_load_preset(h, pPtr, fxp.length);
      mod._free(pPtr);
      if (!loaded) throw new Error('wasm_synth_load_preset failed');
      const bufL = mod._malloc(32 * 4);
      const bufR = mod._malloc(32 * 4);
      mod._wasm_synth_midi_event(h, 0x90, 60, 100);
      let sumSq = 0;
      let nonFinite = 0;
      const total = 32 * 64; // 2048 frames
      for (let b = 0; b < 64; b++) {
        mod._wasm_synth_process_32(h, bufL, bufR);
        const lOff = bufL >> 2;
        const rOff = bufR >> 2;
        for (let i = 0; i < 32; i++) {
          const a = mod.HEAPF32[lOff + i];
          const c = mod.HEAPF32[rOff + i];
          if (!Number.isFinite(a) || !Number.isFinite(c)) nonFinite++;
          sumSq += a * a + c * c;
        }
      }
      mod._free(bufL);
      mod._free(bufR);
      mod._wasm_synth_destroy(h);
      return { rms: Math.sqrt(sumSq / (total * 2)), nonFinite };
    });

    expect(audioStats.nonFinite).toBe(0);
    expect(audioStats.rms).toBeGreaterThan(0.005);

    await assertNoErrorBoundary(page);
    await errors.assertClean();
  });
});
