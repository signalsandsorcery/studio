/**
 * S-926: the bus meters reserve their space. A panel bus with no level (disengaged, no tracks), a quiet level,
 * and a hot level whose CLIP latch has fired must lay out identically: Steve saw the strip shift "slightly" when a
 * track was added and the levels arrived. The cause was the compact LevelMeter's CLIP badge, an in-flow 9px text
 * span that grew a 5px meter to ~15px. jsdom has no layout, so this asserts the layout-bearing inline styles: each
 * meter's box is pinned to the bar height, and nothing that appears with a level is in the flow.
 *
 * Imports the SDK SOURCE from the submodule (the convention of PanelMasterStrip.test.tsx).
 */

import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';
import {
  PanelMasterStrip,
  type PanelMasterStripProps,
} from '../../../../../sas-plugin-sdk/src/components/PanelMasterStrip';
import { LevelMeter } from '../../../../../sas-plugin-sdk/src/components/LevelMeter';
import type { PanelBusLevels } from '../../../../../sas-plugin-sdk/src/types/plugin-sdk.types';

function renderStrip(levels: PanelBusLevels | null, engaged: boolean): void {
  const props: PanelMasterStripProps = {
    bus: { engaged, volume: 0, muted: false, soloed: false, fx: [] },
    levels,
    availableFx: [],
    fxPickerOpen: false,
    onToggleFxPicker: jest.fn(),
    onVolumeChange: jest.fn(),
    onMuteToggle: jest.fn(),
    onSoloToggle: jest.fn(),
    onAddFx: jest.fn(),
    onRemoveFx: jest.fn(),
    onToggleFxEnabled: jest.fn(),
  };
  render(<PanelMasterStrip {...props} />);
}

/** What decides a meter's box: its own pinned height, and the children that take part in the flow. */
function meterBox(testId: string): { height: string; position: string; inFlow: string[] } {
  const el = screen.getByTestId(testId);
  const inFlow = Array.from(el.children)
    .filter((c: Element) => (c as HTMLElement).style.position !== 'absolute')
    .map((c: Element) => `${c.tagName}:${(c as HTMLElement).style.height}`);
  return { height: el.style.height, position: el.style.position, inFlow };
}

function busLayout(): Record<string, ReturnType<typeof meterBox>> {
  return { left: meterBox('bus-meter-left'), right: meterBox('bus-meter-right') };
}

describe('S-926 bus meters reserve their space', () => {
  afterEach(cleanup);

  it('a bus with no level, a quiet level and a clipped level lay out the same', () => {
    renderStrip(null, false);
    const none = busLayout();
    cleanup();

    renderStrip({ leftDb: -30, rightDb: -32, clipped: false }, true);
    const quiet = busLayout();
    cleanup();

    renderStrip({ leftDb: 0.4, rightDb: -0.2, clipped: true }, true);
    const hot = busLayout();
    // The clip did latch: the badge is there, drawn over the bar, out of flow.
    const badge = screen.getByTestId('bus-meter-left-clip');
    expect(badge.style.position).toBe('absolute');

    expect(none.left).toEqual({ height: '5px', position: 'relative', inFlow: ['DIV:5px'] });
    expect(none.right).toEqual(none.left);
    expect(quiet).toEqual(none);
    expect(hot).toEqual(none);
  });

  it('both meters render before any level exists (the space is there from the start)', () => {
    renderStrip(null, false);
    expect(screen.getByTestId('bus-meter')).toBeTruthy();
    expect(screen.getByTestId('bus-meter-left')).toBeTruthy();
    expect(screen.getByTestId('bus-meter-right')).toBeTruthy();
  });
});

describe('S-926 compact LevelMeter (track strips, scene strips) keeps its box', () => {
  afterEach(cleanup);

  it('inactive, active and clipped compact meters share one box', () => {
    render(<LevelMeter compact active={false} peakDb={-120} data-testid="m" />);
    const idle = meterBox('m');
    cleanup();
    render(<LevelMeter compact active peakDb={-6} peakHoldDb={-3} data-testid="m" />);
    const active = meterBox('m');
    cleanup();
    render(<LevelMeter compact active peakDb={0.5} peakHoldDb={0.5} clipped data-testid="m" />);
    const clipped = meterBox('m');
    expect(screen.getByTestId('m-clip').style.position).toBe('absolute');

    expect(idle).toEqual({ height: '5px', position: 'relative', inFlow: ['DIV:5px'] });
    expect(active).toEqual(idle);
    expect(clipped).toEqual(idle);
  });

  it('the full-size meter keeps its in-flow readout and badge (unchanged)', () => {
    render(<LevelMeter active peakDb={0.5} clipped data-testid="m" />);
    expect(screen.getByTestId('m').style.height).toBe('');
    expect(screen.getByTestId('m-clip').style.position).toBe('');
  });
});
