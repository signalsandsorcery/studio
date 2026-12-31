/**
 * Unified track drawer (SDK TrackRow + TrackDrawer): ONE drawer with a flat
 * contextual tab strip computed from the callbacks the host panel provides —
 * replacing the old two-mutually-exclusive-drawers (FX vs "Sound") model. The
 * "Sound" title is gone; the tabs are the header. sas-app consumes the built
 * SDK via the @signalsandsorcery/plugin-sdk file: dep, so this exercises the
 * shipped dist exactly as the drum/synth/instrument/loops panels do.
 */
import { render, screen, fireEvent } from '@testing-library/react';
import { useState } from 'react';
import {
  TrackRow,
  type DrawerTab,
  type SDKTrackRowProps,
  type PluginHost,
} from '@signalsandsorcery/plugin-sdk';

/** Minimal host stub that enables the FX tab (3rd-party FX surface). */
const fxHost = (): PluginHost =>
  ({
    getTrackExternalFx: async (): Promise<unknown[]> => [],
    getAvailableFx: async (): Promise<unknown[]> => [],
  }) as unknown as PluginHost;

function baseProps(overrides: Partial<SDKTrackRowProps> = {}): SDKTrackRowProps {
  return {
    track: { id: 't1', name: 'Bass', role: 'bass' },
    runtimeState: { muted: false, solo: false, volume: 0.75, pan: 0 },
    drawerOpen: true,
    drawerTab: 'fx',
    isGenerating: false,
    hasMidi: true,
    onDelete: jest.fn(),
    onMuteToggle: jest.fn(),
    onSoloToggle: jest.fn(),
    onVolumeChange: jest.fn(),
    onPanChange: jest.fn(),
    ...overrides,
  } as SDKTrackRowProps;
}

const tabTestids = (): string[] =>
  Array.from(screen.getByTestId('sdk-drawer-tabs').querySelectorAll('button')).map(
    (b) => b.getAttribute('data-testid') ?? '',
  );

describe('Unified track drawer — computed tab strip', () => {
  it('drum-style (FX + History + Import) shows exactly those tabs, no Pick', () => {
    render(
      <TrackRow
        {...baseProps({
          externalFxHost: fxHost(),
          onRestoreSound: jest.fn(),
          onImportSound: jest.fn(),
          soundHistory: [],
          soundHistoryCursor: -1,
        })}
      />,
    );
    expect(tabTestids()).toEqual([
      'sdk-drawer-tab-fx',
      'sdk-drawer-tab-history',
      'sdk-drawer-tab-import',
    ]);
  });

  it('adds the Pick tab when an instrument picker (onInstrumentSelect) is wired', () => {
    render(
      <TrackRow
        {...baseProps({
          externalFxHost: fxHost(),
          onInstrumentSelect: jest.fn(),
          availableInstruments: [],
          onRefreshInstruments: jest.fn(),
          onRestoreSound: jest.fn(),
          onImportSound: jest.fn(),
          soundHistory: [],
        })}
      />,
    );
    // Order is always FX → Pick → History → Import.
    expect(tabTestids()).toEqual([
      'sdk-drawer-tab-fx',
      'sdk-drawer-tab-pick',
      'sdk-drawer-tab-history',
      'sdk-drawer-tab-import',
    ]);
  });

  it('loops-style (FX only) hides the strip and renders FX directly', () => {
    render(<TrackRow {...baseProps({ externalFxHost: fxHost() })} />);
    expect(screen.queryByTestId('sdk-drawer-tabs')).toBeNull();
    expect(screen.getByTestId('sdk-drawer-fx')).toBeTruthy();
  });

  it('renders no "Sound" title — the tabs replace it', () => {
    render(
      <TrackRow
        {...baseProps({
          externalFxHost: fxHost(),
          onRestoreSound: jest.fn(),
          soundHistory: [],
        })}
      />,
    );
    expect(screen.queryByText('Sound')).toBeNull();
  });
});

describe('Unified track drawer — tab switching (controlled)', () => {
  it('switches FX ↔ History without closing the drawer', () => {
    function Harness(): React.ReactElement {
      const [tab, setTab] = useState<DrawerTab>('fx');
      return (
        <TrackRow
          {...baseProps({
            drawerTab: tab,
            onTabChange: setTab,
            externalFxHost: fxHost(),
            onRestoreSound: jest.fn(),
            soundHistory: [{ label: 'kick 1', descriptor: 'k1' }],
            soundHistoryCursor: 0,
          })}
        />
      );
    }
    render(<Harness />);

    // Starts on the FX tab.
    expect(screen.getByTestId('sdk-drawer-fx')).toBeTruthy();
    expect(screen.queryByTestId('sdk-history-list')).toBeNull();

    // Click History → body swaps, the drawer stays mounted (not closed).
    fireEvent.click(screen.getByTestId('sdk-drawer-tab-history'));
    expect(screen.getByTestId('sdk-track-drawer')).toBeTruthy();
    expect(screen.getByTestId('sdk-history-list')).toBeTruthy();
    expect(screen.queryByTestId('sdk-drawer-fx')).toBeNull();

    // Click FX again → back to FX, still open.
    fireEvent.click(screen.getByTestId('sdk-drawer-tab-fx'));
    expect(screen.getByTestId('sdk-drawer-fx')).toBeTruthy();
    expect(screen.queryByTestId('sdk-history-list')).toBeNull();
  });

  it('does not render the drawer body when drawerOpen is false', () => {
    render(
      <TrackRow
        {...baseProps({
          drawerOpen: false,
          externalFxHost: fxHost(),
          onRestoreSound: jest.fn(),
          soundHistory: [],
        })}
      />,
    );
    expect(screen.queryByTestId('sdk-track-drawer')).toBeNull();
  });

  it('renders close button on FX and Synth tabs and closes via button or Escape', () => {
    const onCloseDrawer = jest.fn();
    const { rerender } = render(
      <TrackRow
        {...baseProps({
          drawerOpen: true,
          drawerTab: 'fx',
          onCloseDrawer,
          externalFxHost: fxHost(),
          onInstrumentSelect: jest.fn(),
          availableInstruments: [],
        })}
      />,
    );
    fireEvent.click(screen.getByTestId('sdk-drawer-close'));
    expect(onCloseDrawer).toHaveBeenCalledTimes(1);

    rerender(
      <TrackRow
        {...baseProps({
          drawerOpen: true,
          drawerTab: 'pick',
          onCloseDrawer,
          externalFxHost: fxHost(),
          onInstrumentSelect: jest.fn(),
          availableInstruments: [],
        })}
      />,
    );
    fireEvent.click(screen.getByTestId('sdk-drawer-close'));
    expect(onCloseDrawer).toHaveBeenCalledTimes(2);

    fireEvent.keyDown(screen.getByTestId('sdk-track-drawer'), { key: 'Escape' });
    expect(onCloseDrawer).toHaveBeenCalledTimes(3);
  });

  it('renders close button on single-tab (FX-only) drawers too', () => {
    const onCloseDrawer = jest.fn();
    render(
      <TrackRow
        {...baseProps({
          drawerOpen: true,
          drawerTab: 'fx',
          onCloseDrawer,
          externalFxHost: fxHost(),
        })}
      />,
    );
    expect(screen.getByTestId('sdk-drawer-bar')).toBeTruthy();
    fireEvent.click(screen.getByTestId('sdk-drawer-close'));
    expect(onCloseDrawer).toHaveBeenCalledTimes(1);
  });
});

describe('Unified track drawer — the default instrument', () => {
  const synth = { pluginId: 'web-synth', name: 'Web Poly Synth', manufacturer: 'S&S', type: 'internal' as const, category: 'synth' };
  const pick = (instruments: SDKTrackRowProps['availableInstruments']) => {
    const onInstrumentSelect = jest.fn();
    render(<TrackRow {...baseProps({ drawerTab: 'pick', currentInstrumentPluginId: null, onInstrumentSelect, availableInstruments: instruments })} />);
    return onInstrumentSelect;
  };

  it('is Simulacrum when no instrument says that it is the default', () => {
    pick([synth]);
    expect(screen.getByTitle('Simulacrum — Default instrument')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Web Poly Synth/ })).toBeTruthy();
  });

  it('has the name of the one that says so, stands there once, and is chosen as the default', () => {
    const chosen = pick([{ ...synth, isDefault: true }]);
    expect(screen.queryByText(/Simulacrum/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Web Poly Synth/ }));
    expect(chosen).toHaveBeenCalledWith('web-synth');
  });
});
