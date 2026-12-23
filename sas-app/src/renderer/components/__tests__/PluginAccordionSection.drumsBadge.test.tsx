import React from 'react';
import { describe, it, expect, afterEach } from '@jest/globals';
import { render, screen } from '@testing-library/react';
jest.mock('@signalsandsorcery/plugin-sdk', () => ({ PluginError: class PluginError extends Error {} }));
import { PluginAccordionSection } from '../PluginAccordionSection';
import type { GeneratorPlugin, PluginHost } from '../../../shared/types/plugin-sdk.types';

function makeMockPlugin(id: string, displayName: string): GeneratorPlugin {
  const StubUI: React.FC = () => <div data-testid="stub-plugin-ui">Stub</div>;
  return {
    id,
    displayName,
    manifest: { id, displayName, version: '1.0.0' },
    getUIComponent: () => StubUI,
  } as unknown as GeneratorPlugin;
}

const mockHost = {
  onPluginTrackChange: () => () => {},
  getPluginTracks: async () => [],
} as unknown as PluginHost;

describe('PluginAccordionSection Drums pack status badge', () => {
  const origBrowserAudio = (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__;

  afterEach(() => {
    if (origBrowserAudio === undefined) {
      delete (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__;
    } else {
      (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = origBrowserAudio;
    }
  });

  it('stays hidden in Electron mode (when __SAS_BROWSER_AUDIO__ is absent)', () => {
    delete (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__;
    render(
      <PluginAccordionSection
        plugin={makeMockPlugin('@signalsandsorcery/drum-generator', 'Drums')}
        host={mockHost}
        isExpanded={true}
        onToggle={() => {}}
        onExpand={() => {}}
        activeSceneId="scene-1"
        isAuthenticated={false}
        isConnected={true}
      />,
    );
    expect(screen.queryByTestId('web-sample-pack-status-badge')).toBeNull();
  });

  it('renders BrowserSamplePackStatusBadge for drum-generator in browser mode', async () => {
    (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = {};
    render(
      <PluginAccordionSection
        plugin={makeMockPlugin('@signalsandsorcery/drum-generator', 'Drums')}
        host={mockHost}
        isExpanded={true}
        onToggle={() => {}}
        onExpand={() => {}}
        activeSceneId="scene-1"
        isAuthenticated={false}
        isConnected={true}
      />,
    );
    const badge = await screen.findByTestId('web-sample-pack-status-badge');
    expect(badge.getAttribute('data-pack-id')).toBe('sas-drum-pack');
  });

  it('stays hidden for instrument-generator in Electron mode and renders sas-instrument-pack in browser mode', async () => {
    delete (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__;
    const instPlugin = makeMockPlugin('@signalsandsorcery/instrument-generator', 'Instruments');
    const first = render(
      <PluginAccordionSection
        plugin={instPlugin}
        host={mockHost}
        isExpanded={true}
        onToggle={() => {}}
        onExpand={() => {}}
        activeSceneId="scene-1"
        isAuthenticated={false}
        isConnected={true}
      />,
    );
    expect(screen.queryByTestId('web-sample-pack-status-badge')).toBeNull();
    first.unmount();

    (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = {};
    render(
      <PluginAccordionSection
        plugin={instPlugin}
        host={mockHost}
        isExpanded={true}
        onToggle={() => {}}
        onExpand={() => {}}
        activeSceneId="scene-1"
        isAuthenticated={false}
        isConnected={true}
      />,
    );
    const badge = await screen.findByTestId('web-sample-pack-status-badge');
    expect(badge.getAttribute('data-pack-id')).toBe('sas-instrument-pack');
  });
});
