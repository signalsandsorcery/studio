/**
 * Sound-mode ImportTrackModal — the drawer's "Import Sample/Preset" picker.
 *
 * Copying just a sound from another scene IGNORES the contract gate ("different
 * contract, same preset"), so every candidate must be selectable even when the
 * normal whole-track import would reject it, and choosing one fires `onPick`
 * (the panel then reads the sound via host.getTrackSound) — never `importTrack`.
 * Track mode (the default) must still disable gate-failing candidates.
 *
 * sas-app consumes the built SDK via the @signalsandsorcery/plugin-sdk file:
 * dep, so this exercises the shipped dist exactly as the panels do.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ImportTrackModal } from '@signalsandsorcery/plugin-sdk';
import type { ImportCandidateScene, PluginHost } from '@signalsandsorcery/plugin-sdk';

function makeHost(): PluginHost {
  const scenes: ImportCandidateScene[] = [
    {
      sceneId: 'eng-scene-1',
      sceneName: 'Verse',
      tracks: [
        // Gate-disabled (e.g. key mismatch) — importTrack would reject it, but
        // a SOUND import doesn't care about the contract.
        { trackId: 'eng-t1', dbId: 'db-t1', name: 'Warm Bass', role: 'bass', importable: false, disabledReason: 'Key mismatch' },
        { trackId: 'eng-t2', dbId: 'db-t2', name: 'Sub Bass', role: 'bass', importable: true },
      ],
    },
  ];
  return {
    listImportableTracks: jest.fn(async () => scenes),
    importTrack: jest.fn(async () => ({ id: 'x', name: 'x' })),
    showToast: jest.fn(),
  } as unknown as PluginHost;
}

describe('ImportTrackModal — sound mode', () => {
  it('lets you pick a gate-disabled track and fires onPick (never importTrack)', async () => {
    const host = makeHost();
    const onPick = jest.fn();
    render(
      <ImportTrackModal
        host={host}
        open
        mode="sound"
        title="Import Sample"
        onClose={() => {}}
        onImported={() => {}}
        onPick={onPick}
        testIdPrefix="t"
      />,
    );

    fireEvent.click(await screen.findByTestId('t-scene'));
    const rows = (await screen.findAllByTestId('t-track')) as HTMLButtonElement[];
    expect(rows).toHaveLength(2);
    // BOTH selectable despite the first failing the contract gate.
    expect(rows.every((r) => !r.disabled)).toBe(true);

    fireEvent.click(rows[0]); // the gate-disabled one
    await waitFor(() =>
      expect(onPick).toHaveBeenCalledWith(
        expect.objectContaining({ sourceTrackDbId: 'db-t1', trackName: 'Warm Bass', sceneName: 'Verse' }),
      ),
    );
    expect(host.importTrack).not.toHaveBeenCalled();
  });

  it('track mode (default) still disables gate-failing candidates', async () => {
    const host = makeHost();
    render(
      <ImportTrackModal host={host} open onClose={() => {}} onImported={() => {}} testIdPrefix="t2" />,
    );

    fireEvent.click(await screen.findByTestId('t2-scene'));
    const rows = (await screen.findAllByTestId('t2-track')) as HTMLButtonElement[];
    expect(rows[0].disabled).toBe(true); // importable: false
    expect(rows[1].disabled).toBe(false); // importable: true
  });
});
