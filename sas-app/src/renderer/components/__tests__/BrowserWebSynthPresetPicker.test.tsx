import React from 'react';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BrowserWebSynthPresetPicker } from '../BrowserWebSynthPresetPicker';
import { BrowserPluginStateStore } from '../../services/browserPluginState';
import { useSurgeManifestForTests } from '../../services/browserSurgePresets';

describe('BrowserWebSynthPresetPicker', () => {
  const origBrowserAudio = (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__;
  const origElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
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

  it('renders nothing in Electron mode (when __SAS_BROWSER_AUDIO__ is absent)', () => {
    delete (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__;
    const { container } = render(
      <BrowserWebSynthPresetPicker
        pluginId="@signalsandsorcery/synth-generator"
        activeSceneId="scene-1"
        isExpanded={true}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('renders nothing for non-synth plugins such as drum-generator', () => {
    (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = {};
    const { container } = render(
      <BrowserWebSynthPresetPicker
        pluginId="@signalsandsorcery/drum-generator"
        activeSceneId="scene-1"
        isExpanded={true}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('persists meta.presetId via updateTrack and triggers previewPreset on click', async () => {
    const store = new BrowserPluginStateStore();
    const synthId = '@signalsandsorcery/synth-generator';
    const created = store.addTrack(synthId, { name: 'Lead 1', role: 'lead' }, 'scene-1');

    const invokeMock = jest.fn(async (pid: string, method: string, args: unknown[] = [], sid?: string | null) => {
      if (method === 'previewPreset') {
        return { success: true, presetId: args[0] };
      }
      return store.invoke(pid, method, args, sid).result;
    });

    (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = {};
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      pluginHost: { invoke: invokeMock },
    };

    render(
      <BrowserWebSynthPresetPicker
        pluginId={synthId}
        activeSceneId="scene-1"
        isExpanded={true}
      />,
    );

    const select = await screen.findByTestId('web-synth-preset-select');
    expect(select.querySelectorAll('option').length).toBe(18);

    fireEvent.change(select, { target: { value: 'pad-warm-analog' } });
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        synthId,
        'updateTrack',
        [created.id, { meta: { presetId: 'pad-warm-analog' } }],
        'scene-1',
      );
    });

    // Verify BrowserPluginStateStore persisted meta.presetId across reload
    const reloaded = new BrowserPluginStateStore();
    const persisted = reloaded.getSceneTracks(synthId, 'scene-1');
    expect(persisted[0].meta?.presetId).toBe('pad-warm-analog');

    // Click Preview -> calls previewPreset with selected preset
    fireEvent.click(screen.getByTestId('web-synth-preset-preview'));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        synthId,
        'previewPreset',
        ['pad-warm-analog'],
        'scene-1',
      );
    });
  });

  it('restores saved meta.presetId after unmount -> reload -> remount (including bass-generator)', async () => {
    const bassId = '@signalsandsorcery/bass-generator';
    const initialStore = new BrowserPluginStateStore();
    const created = initialStore.addTrack(bassId, { name: 'Bassline', role: 'bass' }, 'scene-1');

    (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = {};
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      pluginHost: {
        invoke: async (pid: string, method: string, args: unknown[] = [], sid?: string | null) =>
          initialStore.invoke(pid, method, args, sid).result,
      },
    };

    const firstRender = render(
      <BrowserWebSynthPresetPicker
        pluginId={bassId}
        activeSceneId="scene-1"
        isExpanded={true}
      />,
    );

    const select1 = (await screen.findByTestId('web-synth-preset-select')) as HTMLSelectElement;
    fireEvent.change(select1, { target: { value: 'bass-acid-saw' } });
    await waitFor(() => {
      expect(new BrowserPluginStateStore().getSceneTracks(bassId, 'scene-1')[0].meta?.presetId).toBe('bass-acid-saw');
    });
    firstRender.unmount();

    // Simulate hard reload: fresh BrowserPluginStateStore reading from sas-web-plugin-state-v1
    const reloadedStore = new BrowserPluginStateStore();
    (window as unknown as { electronAPI?: unknown }).electronAPI = {
      pluginHost: {
        invoke: async (pid: string, method: string, args: unknown[] = [], sid?: string | null) =>
          reloadedStore.invoke(pid, method, args, sid).result,
      },
    };

    render(
      <BrowserWebSynthPresetPicker
        pluginId={bassId}
        activeSceneId="scene-1"
        isExpanded={true}
      />,
    );

    const select2 = (await screen.findByTestId('web-synth-preset-select')) as HTMLSelectElement;
    expect(select2.value).toBe('bass-acid-saw');
    expect(reloadedStore.getSceneTracks(bassId, 'scene-1')[0].id).toBe(created.id);
  });

  it('defaults to Surge XT factory presets with role-ordered categories when Surge catalog is loaded', async () => {
    useSurgeManifestForTests({
      schemaVersion: 1,
      assets: {},
      presets: [
        { id: 'factory/basses/attacky', name: 'Attacky', folder: 'Basses', category: 'Bass', role: 'bass', fxpPath: 'patches_factory/Basses/Attacky.fxp', shuffleEligible: true },
        { id: 'factory/basses/deep-end', name: 'Deep end', folder: 'Basses', category: 'Bass', role: 'bass', fxpPath: 'patches_factory/Basses/Deep end.fxp', shuffleEligible: true },
        { id: 'factory/leads/asymptote', name: 'Asymptote', folder: 'Leads', category: 'Monosynth', role: 'lead', fxpPath: 'patches_factory/Leads/Asymptote.fxp', shuffleEligible: true },
      ],
    });
    try {
      const bassId = '@signalsandsorcery/bass-generator';
      const store = new BrowserPluginStateStore();
      const created = store.addTrack(bassId, { name: 'Bass 1', role: 'bass' }, 'scene-1');
      const invokeMock = jest.fn(async (pid: string, method: string, args: unknown[] = [], sid?: string | null) => {
        if (method === 'previewPreset') return { success: true, presetId: args[0] };
        return store.invoke(pid, method, args, sid).result;
      });
      (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = {};
      (window as unknown as { electronAPI?: unknown }).electronAPI = { pluginHost: { invoke: invokeMock } };

      render(
        <BrowserWebSynthPresetPicker
          pluginId={bassId}
          activeSceneId="scene-1"
          isExpanded={true}
        />,
      );

      expect((await screen.findByTestId('web-synth-engine-label')).textContent).toBe('Surge XT');
      const select = (await screen.findByTestId('web-synth-preset-select')) as HTMLSelectElement;
      expect(select.value).toBe('surge:factory/basses/attacky');
      // Mapped category (BASSES) appears before unmapped categories (LEADS)
      const groups = Array.from(select.querySelectorAll('optgroup')).map((g) => g.getAttribute('label'));
      expect(groups).toEqual(['BASSES', 'LEADS']);

      fireEvent.change(select, { target: { value: 'surge:factory/basses/deep-end' } });
      await waitFor(() => {
        expect(invokeMock).toHaveBeenCalledWith(
          bassId,
          'updateTrack',
          [created.id, { meta: { presetId: 'surge:factory/basses/deep-end' } }],
          'scene-1',
        );
      });

      fireEvent.click(screen.getByTestId('web-synth-preset-preview'));
      await waitFor(() => {
        expect(invokeMock).toHaveBeenCalledWith(
          bassId,
          'previewPreset',
          ['surge:factory/basses/deep-end'],
          'scene-1',
        );
      });
    } finally {
      useSurgeManifestForTests(null);
    }
  });
});
