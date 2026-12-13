/**
 * Unified track drawer — the "Import" tab. Elevates the cross-scene sound copy
 * (drum sample / synth preset / instrument zones) into a first-class tab with a
 * short explanation. The blurb noun is derived from importSoundLabel so the SDK
 * component stays family-agnostic.
 *
 * Two wirings, covered here:
 *   - `onImportPick` (SDK 3.1.0) — the scene → track browser renders INLINE, so
 *     selecting the tab already shows the options. This is what every shipping
 *     panel uses.
 *   - `onImportSound` alone — the legacy button that opens the panel's own
 *     modal, kept so consumers that haven't moved over still work.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import {
  TrackRow,
  type SDKTrackRowProps,
  type PluginHost,
  type ImportCandidateScene,
} from '@signalsandsorcery/plugin-sdk';

/** Minimal host stub that enables the FX tab (3rd-party FX surface). */
const fxHost = (): PluginHost =>
  ({
    getTrackExternalFx: async (): Promise<unknown[]> => [],
    getAvailableFx: async (): Promise<unknown[]> => [],
  }) as unknown as PluginHost;

const IMPORT_SCENES: ImportCandidateScene[] = [
  {
    sceneId: 'eng-scene-1',
    sceneName: 'Verse',
    tracks: [
      { trackId: 'eng-t1', dbId: 'db-t1', name: 'Warm Bass', role: 'bass', importable: true },
    ],
  },
];

/** Host stub that ALSO supports listing import candidates (inline browser). */
const importHost = (): PluginHost =>
  ({
    getTrackExternalFx: async (): Promise<unknown[]> => [],
    getAvailableFx: async (): Promise<unknown[]> => [],
    listImportableTracks: jest.fn(async () => IMPORT_SCENES),
  }) as unknown as PluginHost;

function importTabProps(overrides: Partial<SDKTrackRowProps> = {}): SDKTrackRowProps {
  return {
    track: { id: 't1', name: 'Kick', role: 'kicks' },
    runtimeState: { muted: false, solo: false, volume: 0.75, pan: 0 },
    drawerOpen: true,
    drawerTab: 'import',
    isGenerating: false,
    hasMidi: true,
    onDelete: jest.fn(),
    onMuteToggle: jest.fn(),
    onSoloToggle: jest.fn(),
    onVolumeChange: jest.fn(),
    onPanChange: jest.fn(),
    // Import-tab prerequisites:
    externalFxHost: fxHost(),
    onRestoreSound: jest.fn(),
    soundHistory: [],
    onImportSound: jest.fn(),
    importSoundLabel: 'Import Sample',
    ...overrides,
  } as SDKTrackRowProps;
}

describe('Unified track drawer — Import tab (inline browser)', () => {
  it('lands on the scene list with no button in between', async () => {
    const host = importHost();
    render(
      <TrackRow
        {...importTabProps({
          externalFxHost: host,
          onImportSound: undefined,
          onImportPick: jest.fn(),
        })}
      />,
    );

    // The chooser IS the tab — the old "⇪ Import Sample" dive is gone.
    expect(await screen.findByTestId('sdk-drawer-import-scene')).toBeTruthy();
    expect(screen.queryByTestId('sdk-drawer-import-sound')).toBeNull();
    expect(host.listImportableTracks).toHaveBeenCalledTimes(1);
  });

  it('drilling into a scene and picking a track fires onImportPick', async () => {
    const onImportPick = jest.fn();
    render(
      <TrackRow
        {...importTabProps({ externalFxHost: importHost(), onImportPick })}
      />,
    );

    fireEvent.click(await screen.findByTestId('sdk-drawer-import-scene'));
    fireEvent.click(await screen.findByTestId('sdk-drawer-import-track'));

    await waitFor(() =>
      expect(onImportPick).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceTrackDbId: 'db-t1',
          trackName: 'Warm Bass',
          sceneName: 'Verse',
        }),
      ),
    );
  });

  it('grows no tab when the host cannot list candidates (no dead button)', () => {
    render(
      <TrackRow
        {...importTabProps({
          // fxHost has no listImportableTracks — an older host.
          externalFxHost: fxHost(),
          onImportSound: undefined,
          onImportPick: jest.fn(),
        })}
      />,
    );
    expect(screen.queryByTestId('sdk-drawer-tab-import')).toBeNull();
    expect(screen.queryByTestId('sdk-drawer-import-sound')).toBeNull();
  });

  it('onImportPick alone earns the tab (no onImportSound needed)', async () => {
    render(
      <TrackRow
        {...importTabProps({
          externalFxHost: importHost(),
          onImportSound: undefined,
          onImportPick: jest.fn(),
        })}
      />,
    );
    expect(screen.getByTestId('sdk-drawer-tab-import')).toBeTruthy();
    expect(await screen.findByTestId('sdk-drawer-import-scene')).toBeTruthy();
  });
});

describe('Unified track drawer — Import tab (legacy button fallback)', () => {
  it('shows the sample blurb + "Import Sample" button and fires onImportSound on click', () => {
    const onImportSound = jest.fn();
    render(<TrackRow {...importTabProps({ onImportSound })} />);

    const body = screen.getByTestId('sdk-drawer-import');
    expect(body.textContent).toContain('only the sample changes');

    const btn = screen.getByTestId('sdk-drawer-import-sound');
    expect(btn.textContent).toContain('Import Sample');

    fireEvent.click(btn);
    expect(onImportSound).toHaveBeenCalledTimes(1);
  });

  it('derives the noun from importSoundLabel ("preset" for synth tracks)', () => {
    render(<TrackRow {...importTabProps({ importSoundLabel: 'Import Preset' })} />);
    expect(screen.getByTestId('sdk-drawer-import').textContent).toContain('only the preset changes');
    expect(screen.getByTestId('sdk-drawer-import-sound').textContent).toContain('Import Preset');
  });

  it('the Import button only lives in the tab — not duplicated in a drawer header', () => {
    render(<TrackRow {...importTabProps()} />);
    // Exactly one import button (the old always-visible inline button is gone).
    expect(screen.getAllByTestId('sdk-drawer-import-sound')).toHaveLength(1);
  });
});
