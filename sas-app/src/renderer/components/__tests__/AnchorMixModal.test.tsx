/**
 * AnchorMixModal — the two-phase contract.
 *
 * The behaviour worth pinning is the one that costs the user something if it
 * regresses: changing the TARGET must not fire another measurement (each one
 * stops playback), while changing the ANCHOR TRACK must.
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { AnchorMixModal } from '../AnchorMixModal';
import type { AnchorMixPlan, AnchorMixSceneTrack } from '../../../shared/types/anchor-mix.types';

const TRACKS: AnchorMixSceneTrack[] = [
  { trackDbId: 't-kick', name: 'Kick', role: 'kicks' },
  { trackDbId: 't-bass', name: 'Bass', role: 'bass' },
  { trackDbId: 't-pad', name: 'Pad', role: 'pads' },
];

/** A plan as the service would return it: Kick 0 dB, Bass -2, Pad -6, anchor peak -0.4. */
function makePlan(overrides: Partial<AnchorMixPlan> = {}): AnchorMixPlan {
  return {
    sceneId: 'scene-1',
    anchor: {
      trackDbId: 't-kick',
      engineTrackId: 'e-kick',
      name: 'Kick',
      role: 'kicks',
      rawPeakDb: -0.4,
      faderDb: 0,
      busDb: 0,
      effectivePeakDb: -0.4,
    },
    targetPeakDb: -8,
    requestedDeltaDb: -7.6,
    deltaDb: -7.6,
    clamped: null,
    tracks: [
      { trackDbId: 't-kick', engineTrackId: 'e-kick', name: 'Kick', fromDb: 0, toDb: -7.6, fromSlider: 0.75, toSlider: 0.4 },
      { trackDbId: 't-bass', engineTrackId: 'e-bass', name: 'Bass', fromDb: -2, toDb: -9.6, fromSlider: 0.66, toSlider: 0.35 },
      { trackDbId: 't-pad', engineTrackId: 'e-pad', name: 'Pad', fromDb: -6, toDb: -13.6, fromSlider: 0.5, toSlider: 0.26 },
    ],
    skipped: [],
    warnings: [],
    candidates: [{ trackDbId: 't-kick', name: 'Kick', role: 'kicks' }],
    ...overrides,
  };
}

function setup(overrides: Partial<React.ComponentProps<typeof AnchorMixModal>> = {}): {
  onPlan: jest.Mock;
  onApply: jest.Mock;
  onClose: jest.Mock;
} {
  const onPlan = jest.fn().mockResolvedValue(makePlan());
  const onApply = jest.fn().mockResolvedValue(undefined);
  const onClose = jest.fn();
  render(
    <AnchorMixModal
      open
      tracks={TRACKS}
      onPlan={onPlan}
      onApply={onApply}
      onClose={onClose}
      {...overrides}
    />
  );
  return { onPlan, onApply, onClose };
}

describe('AnchorMixModal', () => {
  it('renders nothing when closed', () => {
    const { container } = render(
      <AnchorMixModal
        open={false}
        tracks={TRACKS}
        onPlan={jest.fn()}
        onApply={jest.fn()}
        onClose={jest.fn()}
      />
    );
    expect(container.firstChild).toBeNull();
  });

  it('measures once on open, with no explicit anchor (auto-pick)', async () => {
    const { onPlan } = setup();
    await waitFor(() => expect(onPlan).toHaveBeenCalledTimes(1));
    expect(onPlan).toHaveBeenCalledWith({ targetPeakDb: -8 });
  });

  it('shows the measurement, the delta, and every before → after row', async () => {
    setup();
    await screen.findByTestId('anchor-mix-modal-summary');
    const summary = screen.getByTestId('anchor-mix-modal-summary').textContent ?? '';
    expect(summary).toContain('Kick');
    expect(summary).toContain('-0.4 dB');
    expect(summary).toContain('-7.6 dB');
    expect(screen.getAllByTestId('anchor-mix-modal-preview-row')).toHaveLength(3);
    expect(screen.getByTestId('anchor-mix-modal-preview').textContent).toContain('-2.0 → -9.6');
  });

  it('re-derives locally when the TARGET changes — no second measurement', async () => {
    const { onPlan } = setup();
    await screen.findByTestId('anchor-mix-modal-summary');

    fireEvent.click(screen.getByTestId('anchor-mix-modal-target-option-12'));

    await waitFor(() =>
      expect(screen.getByTestId('anchor-mix-modal-summary').textContent).toContain('-11.6 dB')
    );
    // The whole point: measuring again would stop playback for nothing.
    expect(onPlan).toHaveBeenCalledTimes(1);
    // Balance preserved in the preview too.
    expect(screen.getByTestId('anchor-mix-modal-preview').textContent).toContain('-2.0 → -13.6');
  });

  it('re-measures when the ANCHOR TRACK changes', async () => {
    const { onPlan } = setup();
    await screen.findByTestId('anchor-mix-modal-summary');

    fireEvent.change(screen.getByTestId('anchor-mix-modal-anchor-select'), {
      target: { value: 't-bass' },
    });

    await waitFor(() => expect(onPlan).toHaveBeenCalledTimes(2));
    expect(onPlan).toHaveBeenLastCalledWith({ targetPeakDb: -8, anchorTrackId: 't-bass' });
  });

  it('adopts the anchor the service actually picked', async () => {
    const onPlan = jest.fn().mockResolvedValue(
      makePlan({
        anchor: { ...makePlan().anchor, trackDbId: 't-bass', name: 'Bass' },
      })
    );
    setup({ onPlan });
    await screen.findByTestId('anchor-mix-modal-summary');
    expect(
      (screen.getByTestId('anchor-mix-modal-anchor-select') as HTMLSelectElement).value
    ).toBe('t-bass');
  });

  it('applies with the resolved anchor so Apply cannot land on a different kick', async () => {
    const { onApply, onClose } = setup();
    await screen.findByTestId('anchor-mix-modal-summary');

    fireEvent.click(screen.getByTestId('anchor-mix-modal-apply-btn'));

    await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
    expect(onApply).toHaveBeenCalledWith({ targetPeakDb: -8, anchorTrackId: 't-kick' });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('keeps the modal open and shows the reason when applying fails', async () => {
    const onApply = jest.fn().mockRejectedValue(new Error('engine offline'));
    const { onClose } = setup({ onApply });
    await screen.findByTestId('anchor-mix-modal-summary');

    fireEvent.click(screen.getByTestId('anchor-mix-modal-apply-btn'));

    const err = await screen.findByTestId('anchor-mix-modal-error');
    expect(err.textContent).toContain('engine offline');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('surfaces a measurement failure instead of a blank preview', async () => {
    const onPlan = jest.fn().mockRejectedValue(new Error('no kick track in this scene'));
    setup({ onPlan });
    const err = await screen.findByTestId('anchor-mix-modal-error');
    expect(err.textContent).toContain('no kick track in this scene');
    expect(screen.queryByTestId('anchor-mix-modal-summary')).toBeNull();
    expect(
      (screen.getByTestId('anchor-mix-modal-apply-btn') as HTMLButtonElement).disabled
    ).toBe(true);
  });

  it('explains a clamped move rather than quietly missing the target', async () => {
    // The clamp is re-derived locally from the tracks' CURRENT levels, so the
    // fixture has to be genuinely out of headroom: the kick already sits at
    // +4 dB, leaving 2 dB below the ceiling, while the target asks for +18.
    const base = makePlan();
    const onPlan = jest.fn().mockResolvedValue({
      ...base,
      anchor: { ...base.anchor, rawPeakDb: -30, faderDb: 4, effectivePeakDb: -26 },
      tracks: [
        { ...base.tracks[0], fromDb: 4, toDb: 4 },
        { ...base.tracks[1], fromDb: 0, toDb: 0 },
      ],
    });
    setup({ onPlan });
    const warning = await screen.findByTestId('anchor-mix-modal-clamp-warning');
    expect(warning.textContent).toContain('loudest');
    expect(warning.textContent).toContain('-24.0 dB');
    // Balance survives the clamp: both tracks moved the same +2 dB.
    const preview = screen.getByTestId('anchor-mix-modal-preview').textContent ?? '';
    expect(preview).toContain('4.0 → 6.0');
    expect(preview).toContain('0.0 → 2.0');
  });

  it('lists skipped tracks with the reason they were left alone', async () => {
    const onPlan = jest.fn().mockResolvedValue(
      makePlan({
        skipped: [
          { trackDbId: 't-off', name: 'Muted Layer', reason: 'fader-off' },
          { trackDbId: 't-anim', name: 'Riser', reason: 'animated-fade' },
        ],
      })
    );
    setup({ onPlan });
    await screen.findByTestId('anchor-mix-modal-summary');
    const rows = screen.getAllByTestId('anchor-mix-modal-skipped-row');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('fader off');
    expect(rows[1].textContent).toContain('animated fade');
  });

  it('shows service warnings verbatim (non-unity bus, capped candidates…)', async () => {
    const onPlan = jest
      .fn()
      .mockResolvedValue(makePlan({ warnings: ['Kick runs through a panel bus at -3.0 dB'] }));
    setup({ onPlan });
    const warning = await screen.findByTestId('anchor-mix-modal-warning-0');
    expect(warning.textContent).toContain('panel bus at -3.0 dB');
  });

  it('warns up front that measuring stops playback', async () => {
    const onPlan = jest.fn().mockReturnValue(new Promise(() => {})); // never resolves
    setup({ onPlan });
    expect(screen.getByTestId('anchor-mix-modal-measuring').textContent).toContain(
      'playback stops'
    );
  });

  it('opens on the caller-supplied target so it remembers the last choice', async () => {
    const { onPlan } = setup({ defaultTargetPeakDb: -6 });
    await waitFor(() => expect(onPlan).toHaveBeenCalledWith({ targetPeakDb: -6 }));
  });

  // The bug this pins: LoopWorkstation re-renders on every meter tick and used
  // to hand down a fresh `onPlan` identity each time. The measure-on-open
  // effect listed `onPlan` in its deps, so each parent render fired another
  // full stop-the-world bounce — hundreds back to back, render lock held, the
  // app dead in the water until the modal was closed.
  it('does not re-measure when the parent re-renders with fresh callbacks', async () => {
    const onPlan = jest.fn().mockResolvedValue(makePlan());
    const onApply = jest.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <AnchorMixModal
        open
        tracks={TRACKS}
        onPlan={onPlan}
        onApply={onApply}
        onClose={jest.fn()}
      />
    );
    await screen.findByTestId('anchor-mix-modal-summary');

    // Five parent renders, each with brand-new handler and track identities.
    for (let i = 0; i < 5; i++) {
      rerender(
        <AnchorMixModal
          open
          tracks={[...TRACKS]}
          onPlan={(...args: Parameters<typeof onPlan>) => onPlan(...args)}
          onApply={(...args: Parameters<typeof onApply>) => onApply(...args)}
          onClose={jest.fn()}
        />
      );
    }

    await waitFor(() => expect(screen.getByTestId('anchor-mix-modal-summary')).toBeTruthy());
    expect(onPlan).toHaveBeenCalledTimes(1);
  });

  it('uses the LATEST onPlan when the user re-measures after a parent re-render', async () => {
    const first = jest.fn().mockResolvedValue(makePlan());
    const second = jest.fn().mockResolvedValue(
      makePlan({ anchor: { ...makePlan().anchor, trackDbId: 't-bass', name: 'Bass' } })
    );
    const { rerender } = render(
      <AnchorMixModal open tracks={TRACKS} onPlan={first} onApply={jest.fn()} onClose={jest.fn()} />
    );
    await screen.findByTestId('anchor-mix-modal-summary');

    // The ref must track the prop, not freeze the mount-time closure.
    rerender(
      <AnchorMixModal open tracks={TRACKS} onPlan={second} onApply={jest.fn()} onClose={jest.fn()} />
    );
    fireEvent.change(screen.getByTestId('anchor-mix-modal-anchor-select'), {
      target: { value: 't-bass' },
    });

    await waitFor(() => expect(second).toHaveBeenCalledTimes(1));
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledWith({ targetPeakDb: -8, anchorTrackId: 't-bass' });
  });

  // Same class of bug on the other prop: `defaultTargetPeakDb` is state in the
  // parent (it remembers the last applied target), and a change while the
  // modal is open must not trigger a bounce either.
  it('does not re-measure when defaultTargetPeakDb changes while open', async () => {
    const onPlan = jest.fn().mockResolvedValue(makePlan());
    const { rerender } = render(
      <AnchorMixModal
        open
        tracks={TRACKS}
        defaultTargetPeakDb={-8}
        onPlan={onPlan}
        onApply={jest.fn()}
        onClose={jest.fn()}
      />
    );
    await screen.findByTestId('anchor-mix-modal-summary');

    rerender(
      <AnchorMixModal
        open
        tracks={TRACKS}
        defaultTargetPeakDb={-6}
        onPlan={onPlan}
        onApply={jest.fn()}
        onClose={jest.fn()}
      />
    );

    await waitFor(() => expect(screen.getByTestId('anchor-mix-modal-summary')).toBeTruthy());
    expect(onPlan).toHaveBeenCalledTimes(1);
  });

  // …but the NEXT open must pick the new default up, which is the whole reason
  // the prop exists.
  it('picks up a changed default on the next open', async () => {
    const onPlan = jest.fn().mockResolvedValue(makePlan());
    const { rerender } = render(
      <AnchorMixModal
        open
        tracks={TRACKS}
        defaultTargetPeakDb={-8}
        onPlan={onPlan}
        onApply={jest.fn()}
        onClose={jest.fn()}
      />
    );
    await waitFor(() => expect(onPlan).toHaveBeenCalledWith({ targetPeakDb: -8 }));

    const props = (open: boolean, target: number): React.ComponentProps<typeof AnchorMixModal> => ({
      open,
      tracks: TRACKS,
      defaultTargetPeakDb: target,
      onPlan,
      onApply: jest.fn(),
      onClose: jest.fn(),
    });
    rerender(<AnchorMixModal {...props(false, -6)} />);
    rerender(<AnchorMixModal {...props(true, -6)} />);

    await waitFor(() => expect(onPlan).toHaveBeenCalledTimes(2));
    expect(onPlan).toHaveBeenLastCalledWith({ targetPeakDb: -6 });
  });
});
