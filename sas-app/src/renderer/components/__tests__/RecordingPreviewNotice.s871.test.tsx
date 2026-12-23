/**
 * S-871 P12 (D-714, D-671): a recording panel shows the host's "coming in the next update" notice before anything is
 * clicked (its own body never mounts: nothing plays, Record is disabled), with a link to the preview list; Settings
 * lists what the preview does not do yet from the one list.
 */
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, jest, afterEach } from '@jest/globals';
import type { GeneratorPlugin, PluginHost, PluginUIProps } from '../../../shared/types/plugin-sdk.types';
import {
  PREVIEW_LIMITATIONS,
  previewLimitationWords,
  PREVIEW_SETTINGS_SECTION,
  RECORDING_PREVIEW_MESSAGE,
  RECORDING_WINDOWS_MESSAGE,
} from '../../../shared/preview/preview-limitations';

jest.mock('../../services/renderer-plugin-host', () => ({ RendererPluginHost: jest.fn() }));
jest.mock('../../services/plugin-component-loader', () => ({ loadPluginComponent: jest.fn() }));

import { PluginAccordionSection } from '../PluginAccordionSection';
import { isRecordingPanelManifest, recordingOffSubtitle, RecordingPreviewNotice } from '../RecordingPreviewNotice';
import { PreviewLimitationsSection } from '../PreviewLimitationsSection';

const panelMounted = jest.fn();
function RecorderUI(_props: PluginUIProps): React.ReactElement {
  panelMounted();
  return <button data-testid="real-record-button">Record</button>;
}

function recorderPlugin(): GeneratorPlugin {
  return {
    id: '@signalsandsorcery/recorder',
    displayName: 'Recorder',
    version: '1.0.0',
    description: 'test',
    generatorType: 'audio',
    activate: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deactivate: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    getUIComponent: jest.fn().mockReturnValue(RecorderUI) as GeneratorPlugin['getUIComponent'],
    getSettingsSchema: jest.fn().mockReturnValue(null) as GeneratorPlugin['getSettingsSchema'],
  };
}

describe('the recording panel in the preview', () => {
  it('a manifest with capabilities.audioCapture is a recording panel', () => {
    expect(isRecordingPanelManifest({ capabilities: { audioCapture: true } })).toBe(true);
    expect(isRecordingPanelManifest({ capabilities: {} })).toBe(false);
    expect(isRecordingPanelManifest(undefined)).toBe(false);
  });

  it('shows the notice instead of the panel: the panel never mounts and Record is disabled', () => {
    panelMounted.mockClear();
    render(
      <PluginAccordionSection
        plugin={recorderPlugin()}
        host={{} as unknown as PluginHost}
        isExpanded={true}
        onToggle={jest.fn()}
        onExpand={jest.fn()}
        activeSceneId="scene-1"
        isAuthenticated={true}
        isConnected={true}
        recordingRefused={true}
      />
    );
    expect(screen.getByTestId('recording-preview-notice').textContent).toContain(RECORDING_PREVIEW_MESSAGE);
    expect((screen.getByTestId('recording-preview-record-button') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByTestId('real-record-button')).toBeNull();
    expect(panelMounted).not.toHaveBeenCalled();
  });

  it('its link opens Settings at the preview list', () => {
    const seen: Array<string | undefined> = [];
    const listener = (e: Event): void => {
      seen.push((e as CustomEvent<{ section?: string }>).detail?.section);
    };
    window.addEventListener('openSettings', listener);
    render(
      <PluginAccordionSection
        plugin={recorderPlugin()}
        host={{} as unknown as PluginHost}
        isExpanded={true}
        onToggle={jest.fn()}
        onExpand={jest.fn()}
        activeSceneId={null}
        isAuthenticated={true}
        isConnected={true}
        recordingRefused={true}
      />
    );
    fireEvent.click(screen.getByTestId('recording-preview-link'));
    window.removeEventListener('openSettings', listener);
    expect(seen).toEqual([PREVIEW_SETTINGS_SECTION]);
  });

  it('without the flag the panel mounts as before', () => {
    panelMounted.mockClear();
    render(
      <PluginAccordionSection
        plugin={recorderPlugin()}
        host={{} as unknown as PluginHost}
        isExpanded={true}
        onToggle={jest.fn()}
        onExpand={jest.fn()}
        activeSceneId="scene-1"
        isAuthenticated={true}
        isConnected={true}
      />
    );
    expect(screen.getByTestId('real-record-button')).toBeTruthy();
    expect(screen.queryByTestId('recording-preview-notice')).toBeNull();
  });
});

describe('Settings: what the preview does not do yet', () => {
  it('lists every in-app item, not the release-notes-only ones, plus the provenance note', () => {
    render(<PreviewLimitationsSection />);
    for (const item of PREVIEW_LIMITATIONS) {
      if (item.inApp) expect(screen.getByTestId(`preview-limitation-${item.id}`).textContent).toContain(previewLimitationWords(item).text);
      else expect(screen.queryByTestId(`preview-limitation-${item.id}`)).toBeNull();
    }
    // Recording is on and the output picker offers System default, so neither is listed as off
    const shown = screen.getByTestId('preview-limitations').textContent;
    expect(shown).toContain('Recording works on macOS and Linux');
    expect(shown).not.toContain('This preview cannot record audio');
    expect(shown).not.toContain('following the system default device');
    // S-903 MED-2 (D-719): Steve's wording, word for word
    expect(screen.getByTestId('preview-provenance').textContent).toBe(
      "Some built-in audio processing (mixer levels, fades, the sampler, the compressor) is adapted from Tracktion Engine's GPL-3.0 code, so this release is licensed GPL-3.0. Tracktion and JUCE are no longer bundled or linked. We are rewriting those parts from scratch."
    );
  });

  describe('what it requires', () => {
    type Api = { electronAPI?: { setup?: { platform?: string } } };
    const before = (window as unknown as Api).electronAPI;
    afterEach(() => {
      (window as unknown as Api).electronAPI = before;
    });

    it.each([
      ['darwin', 'Requires macOS 13 or later, Apple silicon.'],
      ['win32', 'Requires Windows 10 or 11, 64-bit.'],
      ['linux', 'Requires Ubuntu 22.04 or newer, or another Linux with glibc 2.34 or newer, 64-bit x86.'],
    ])('on %s it names that system', (platform, words) => {
      (window as unknown as Api).electronAPI = { setup: { platform } };
      render(<PreviewLimitationsSection />);
      expect(screen.getByTestId('preview-requirement').textContent).toBe(words);
    });

    it('on the Web, where the host names no system, it requires none', () => {
      (window as unknown as Api).electronAPI = { setup: {} };
      render(<PreviewLimitationsSection />);
      expect(screen.queryByTestId('preview-requirement')).toBeNull();
    });
  });
});

describe('D-878 / D-872: the notice says why recording is off', () => {
  type W = { __SAS_RECORDING_OFF_REASON__?: unknown };
  afterEach(() => {
    delete (window as unknown as W).__SAS_RECORDING_OFF_REASON__;
  });

  it('on Windows it says recording comes in a later build (no working Record button)', () => {
    (window as unknown as W).__SAS_RECORDING_OFF_REASON__ = 'windows';
    render(<RecordingPreviewNotice />);
    expect(screen.getByTestId('recording-preview-notice').textContent).toContain(RECORDING_WINDOWS_MESSAGE);
    expect(screen.getByTestId('recording-preview-record-button')).toHaveProperty('disabled', true);
    expect(screen.getByTestId('recording-preview-record-button').getAttribute('title')).toBe(RECORDING_WINDOWS_MESSAGE);
    expect(recordingOffSubtitle()).toBe('coming in a later build');
  });

  it('an opted-out run keeps the previews\' words', () => {
    (window as unknown as W).__SAS_RECORDING_OFF_REASON__ = 'opted-out';
    render(<RecordingPreviewNotice />);
    expect(screen.getByTestId('recording-preview-notice').textContent).toContain(RECORDING_PREVIEW_MESSAGE);
    expect(recordingOffSubtitle()).toBe('coming in the next update');
  });
});
