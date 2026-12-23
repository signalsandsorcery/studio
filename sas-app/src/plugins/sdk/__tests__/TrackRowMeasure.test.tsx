/**
 * @jest-environment jsdom
 */
jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

import React from 'react';
import { render } from '@testing-library/react';
import { TrackRow } from '../../../../../sas-plugin-sdk/src/components/TrackRow';

const nothing = (): void => undefined;
const row = (isGenerating: boolean): React.ReactElement => (
  <TrackRow
    track={{ id: 'trk-1', name: 'Kick' }}
    prompt="punchy kick"
    isGenerating={isGenerating}
    runtimeState={{ muted: false, solo: false, volume: 0.8, pan: 0 }}
    drawerOpen={false}
    drawerTab="fx"
    onPromptChange={nothing}
    onGenerate={nothing}
    onCopy={nothing}
    onDelete={nothing}
    onShuffle={nothing}
    onToggleFxDrawer={nothing}
    onToggleDrawer={nothing}
    onMuteToggle={nothing}
    onSoloToggle={nothing}
    onVolumeChange={nothing}
    onPanChange={nothing}
  />
);

it('a row measures its buttons only while it generates, and the overlay then stops where they start', () => {
  const left = jest.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockReturnValue(321);
  try {
    const { rerender, container } = render(row(false));
    expect(left).not.toHaveBeenCalled();
    rerender(row(true));
    expect(left).toHaveBeenCalled();
    expect(container.querySelector<HTMLElement>('[style*="width: 321px"]')).not.toBeNull();
    const reads = left.mock.calls.length;
    rerender(row(false));
    expect(left).toHaveBeenCalledTimes(reads);
  } finally {
    left.mockRestore();
  }
});
