import React from 'react';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BrowserWebSynthPresetPicker } from '../BrowserWebSynthPresetPicker';
import { OpenSourceNoticesSection } from '../Settings/OpenSourceNoticesSection';
import { BrowserPluginStateStore } from '../../services/browserPluginState';
import { OPEN_WEB_SYNTH_PRESET_BROWSER_EVENT } from '../../services/browserTrackSound';
import { SURGE_INSTRUMENT_ID, useSurgeManifestForTests } from '../../services/browserSurgePresets';
import {
  clearWasmInstrumentManifestsForTests,
  installBrowserPresetPrefsBridge,
  SIMULACRUM_INSTRUMENT_ID,
  useWasmInstrumentManifestForTests,
} from '../../services/browserWasmInstruments';
import { installDesktopPresetPrefsBridge } from '../../services/desktopPresetPrefsBridge';
import { encodePresetState } from '../../services/browserTrackSound';

describe('BrowserWebSynthPresetPicker multi-synth & CRUD browser + OpenSourceNoticesSection', () => {
  const origBrowserAudio = (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__;
  const origElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;

  beforeEach(() => {
    localStorage.clear();
    useSurgeManifestForTests(null);
    clearWasmInstrumentManifestsForTests();
  });

  afterEach(() => {
    useSurgeManifestForTests(null);
    clearWasmInstrumentManifestsForTests();
    localStorage.clear();
    if (origBrowserAudio === undefined) {
      delete (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__;
    } else {
      (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = origBrowserAudio;
    }
    if (origElectronApi === undefined) {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    } else {
      (window as unknown as { electronAPI?: unknown }).electronAPI = origElectronApi;
    }
  });

  it('switches synths with role-matched default preset and navigates categories, search, favorites, and user preset CRUD', async () => {
    useSurgeManifestForTests({
      schemaVersion: 1,
      assets: {},
      presets: [
        { id: 'factory/basses/attacky', name: 'Attacky', folder: 'Basses', category: 'Bass', role: 'bass', fxpPath: 'patches_factory/Basses/Attacky.fxp', shuffleEligible: true },
      ],
    });
    useWasmInstrumentManifestForTests('open303-wasm', {
      schemaVersion: 1,
      assets: {},
      presets: [
        { id: 'acid/classic-303', name: 'Classic 303', category: 'Acid Classic', role: 'bass', fxpPath: 'acid/classic-303.json', shuffleEligible: true },
        { id: 'acid/sub-303', name: 'Sub 303', category: 'Deep Sub', role: 'bass', fxpPath: 'acid/sub-303.json', shuffleEligible: true },
      ],
    });

    const bassPlugin = '@signalsandsorcery/bass-generator';
    const store = new BrowserPluginStateStore();
    const track = store.addTrack(bassPlugin, { name: 'Bass 1', role: 'bass' }, 'scene-1');

    const invokeMock = jest.fn(async (pid: string, method: string, args: unknown[] = [], sid?: string | null) => {
      if (method === 'previewPreset') return { success: true, presetId: args[0] };
      if (method === 'setTrackInstrument') {
        const inst = String(args[1]);
        const defaultId = inst === 'open303-wasm' ? 'open303:acid/classic-303' : 'surge:factory/basses/attacky';
        store.updateTrack(pid, String(args[0]), { meta: { instrumentId: inst, presetId: defaultId } }, sid);
        return undefined;
      }
      return store.invoke(pid, method, args, sid).result;
    });

    (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = {};
    (window as unknown as { electronAPI?: unknown }).electronAPI = { pluginHost: { invoke: invokeMock } };

    render(
      <BrowserWebSynthPresetPicker
        pluginId={bassPlugin}
        activeSceneId="scene-1"
        isExpanded={true}
      />,
    );

    // Starts on Surge XT default
    const engineSelect = (await screen.findByTestId('web-synth-engine-select')) as HTMLSelectElement;
    expect(engineSelect.value).toBe(SURGE_INSTRUMENT_ID);

    // Switch synth to Open303 -> calls setTrackInstrument and updates active preset to Open303 bass
    fireEvent.change(engineSelect, { target: { value: 'open303-wasm' } });
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        bassPlugin,
        'setTrackInstrument',
        [track.id, 'open303-wasm'],
        'scene-1',
      );
    });
    const presetSelect = (await screen.findByTestId('web-synth-preset-select')) as HTMLSelectElement;
    expect(presetSelect.value).toBe('open303:acid/classic-303');

    // Open Category & Preset CRUD Browser
    fireEvent.click(screen.getByTestId('web-synth-browser-toggle'));
    expect(await screen.findByTestId('web-synth-category-browser')).toBeDefined();
    expect(screen.getByTestId('web-synth-provenance-bar').textContent).toContain('MIT');

    // Filter by category "Deep Sub"
    fireEvent.click(screen.getByTestId('web-synth-category-deep-sub'));
    expect(screen.getByTestId('web-synth-browser-list').textContent).toContain('Sub 303');
    expect(screen.getByTestId('web-synth-browser-list').textContent).not.toContain('Classic 303');

    // Return to ALL, save a user preset, rename it, and delete it
    fireEvent.click(screen.getByTestId('web-synth-category-all'));
    fireEvent.change(screen.getByTestId('web-synth-save-name-input'), { target: { value: 'Warehouse Acid' } });
    fireEvent.click(screen.getByTestId('web-synth-save-preset-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('web-synth-crud-status').textContent).toContain('Saved "Warehouse Acid"');
    });

    // Switch to My Presets pill -> verify user preset is listed, rename it, then delete it
    fireEvent.click(screen.getByTestId('web-synth-category-my-presets'));
    const listText = screen.getByTestId('web-synth-browser-list').textContent ?? '';
    expect(listText).toContain('Warehouse Acid');

    const renameBtn = screen.getByText('Rename');
    fireEvent.click(renameBtn);
    const renameInput = screen.getByTestId('web-synth-rename-input');
    fireEvent.change(renameInput, { target: { value: 'Warehouse Acid v2' } });
    fireEvent.click(screen.getByTestId('web-synth-rename-save'));
    expect(screen.getByTestId('web-synth-browser-list').textContent).toContain('Warehouse Acid v2');

    fireEvent.click(screen.getByText('Delete'));
    await waitFor(() => {
      expect(screen.getByTestId('web-synth-browser-list').textContent).toContain('No presets match this filter.');
    });
  });

  it('renders interactive GPLv3 & permissive open-source synthesizer notices in Settings About', () => {
    const openUrl = jest.fn();
    render(<OpenSourceNoticesSection onOpenUrl={openUrl} />);

    fireEvent.click(screen.getByTestId('open-source-notices-toggle'));
    const surgeCard = screen.getByTestId('oss-notice-surge-xt-wasm');
    expect(surgeCard.textContent).toContain('GPL-3.0-or-later');
    expect(surgeCard.textContent).toContain('not affiliated with, sponsored by, or endorsed by the Surge Synth Team');

    expect(screen.getByTestId('oss-notice-plaits-wasm').textContent).toContain('MIT');
    expect(screen.getByTestId('oss-notice-msfa-dx7-wasm').textContent).toContain('Apache-2.0');
    expect(screen.getByTestId('oss-notice-sfizz-wasm').textContent).toContain('BSD-2-Clause');
  });

  it('auto-opens the preset browser focused on the requested track when OPEN_WEB_SYNTH_PRESET_BROWSER_EVENT fires', async () => {
    useSurgeManifestForTests({
      schemaVersion: 1,
      assets: {},
      presets: [
        { id: 'factory/leads/alpha', name: 'Alpha Lead', folder: 'Leads', category: 'Lead', role: 'lead', fxpPath: 'patches_factory/Leads/Alpha.fxp', shuffleEligible: true },
      ],
    });
    const synthPlugin = '@signalsandsorcery/synth-generator';
    const store = new BrowserPluginStateStore();
    const track1 = store.addTrack(synthPlugin, { name: 'Lead 1', role: 'lead' }, 'scene-1');
    const track2 = store.addTrack(synthPlugin, { name: 'Lead 2', role: 'lead' }, 'scene-1');

    const invokeMock = jest.fn(async (pid: string, method: string, args: unknown[] = [], sid?: string | null) =>
      store.invoke(pid, method, args, sid).result,
    );
    (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = {};
    (window as unknown as { electronAPI?: unknown }).electronAPI = { pluginHost: { invoke: invokeMock } };

    render(
      <BrowserWebSynthPresetPicker
        pluginId={synthPlugin}
        activeSceneId="scene-1"
        isExpanded={true}
        modalOnly={true}
      />,
    );

    // Hidden while closed in modalOnly mode so no legacy accordion footer shows on normal load.
    expect(screen.queryByTestId('web-synth-preset-picker')).toBeNull();
    expect(screen.queryByTestId('web-synth-category-browser')).toBeNull();

    window.dispatchEvent(
      new CustomEvent(OPEN_WEB_SYNTH_PRESET_BROWSER_EVENT, {
        detail: { pluginId: synthPlugin, trackId: track2.id, open: true, source: 'editor' },
      }),
    );

    expect(await screen.findByTestId('web-synth-category-browser')).toBeDefined();
    await waitFor(() => {
      expect((screen.getByTestId('web-synth-track-select') as HTMLSelectElement).value).toBe(track2.id);
    });
    expect(track1.id).not.toBe(track2.id);

    window.dispatchEvent(
      new CustomEvent(OPEN_WEB_SYNTH_PRESET_BROWSER_EVENT, {
        detail: { pluginId: synthPlugin, trackId: track2.id, open: false, source: 'editor' },
      }),
    );

    await waitFor(() => {
      expect(screen.queryByTestId('web-synth-category-browser')).toBeNull();
      expect(screen.queryByTestId('web-synth-preset-picker')).toBeNull();
    });
  });

  it('does not let installDesktopPresetPrefsBridge overwrite browser __sasPresetPrefs when __isBrowserShim is true', () => {
    useWasmInstrumentManifestForTests(SIMULACRUM_INSTRUMENT_ID, {
      schemaVersion: 1,
      instrument: SIMULACRUM_INSTRUMENT_ID,
      presets: [
        { id: 'sim_fav1', name: 'Warm Sub', category: 'Basses', role: 'bass' },
      ],
    });
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      __isBrowserShim: true,
      mcp: { execute: jest.fn() },
    };

    installBrowserPresetPrefsBridge();
    installDesktopPresetPrefsBridge();

    const bridge = (globalThis as unknown as {
      __sasPresetPrefs?: {
        setFavoriteDescriptor: (descriptor: unknown, fav: boolean) => void;
        listFavorites: () => Array<{ presetId: string; label: string }>;
      };
    }).__sasPresetPrefs;
    expect(bridge).toBeDefined();

    const descriptor = { state: encodePresetState('simulacrum:sim_fav1'), stateType: 'raw' };
    bridge!.setFavoriteDescriptor(descriptor, true);
    expect(bridge!.listFavorites()).toEqual([
      expect.objectContaining({ presetId: 'simulacrum:sim_fav1', label: 'Warm Sub (Basses)' }),
    ]);
  });
});
