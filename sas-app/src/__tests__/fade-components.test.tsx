/**
 * SDK fade components + logic, exercised through the SHIPPED dist exactly as the
 * panels consume them (@signalsandsorcery/plugin-sdk file: dep):
 *
 *  - fade-meta: parseFades / asFadeMeta / buildFadeVolumeCurve / defaultFadeGesture.
 *    A fade is a crossfade with one empty endpoint, so a `volume` fade curve is
 *    one half of the crossfade curve (asserted here).
 *  - FadeModal: diffs the from/to scenes by role to surface orphans (origin-only →
 *    fade out, target-only → fade in), auto-picks the gesture by role, and hands
 *    selection + direction + gesture to onCreate.
 *  - FadeTrackRow: one locked TrackRow + direction badge + a one-sided slider +
 *    a single delete; sound/generation controls omitted.
 *
 * sas-app has no jest-dom, so assertions use plain DOM (truthiness, .disabled).
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import {
  FadeModal,
  FadeTrackRow,
  parseFades,
  asFadeMeta,
  buildFadeVolumeCurve,
  defaultFadeGesture,
  buildCrossfadeVolumeCurves,
} from '@signalsandsorcery/plugin-sdk';
import type { PluginHost, SceneFamilyTrack, FadeLayer } from '@signalsandsorcery/plugin-sdk';

function makeHost(from: SceneFamilyTrack[], to: SceneFamilyTrack[]): PluginHost {
  return {
    listSceneFamilyTracks: jest.fn(async (sceneId: string) =>
      sceneId === 'from' ? from : sceneId === 'to' ? to : [],
    ),
    showToast: jest.fn(),
  } as unknown as PluginHost;
}

/** dbIds shown in a picker list, in render order (rows carry data-value). */
function listValues(testId: string): (string | null)[] {
  return Array.from(
    (screen.getByTestId(testId) as HTMLElement).querySelectorAll('[data-value]'),
  ).map((el) => el.getAttribute('data-value'));
}

function fadeLayer(over: Partial<FadeLayer> = {}): FadeLayer {
  return {
    trackId: 't',
    name: 'n',
    role: 'pads',
    sourceName: 'Source',
    soundLabel: 'Preset',
    runtimeState: { muted: false, solo: false, volume: 0.75, pan: 0 },
    ...over,
  };
}

describe('fade-meta — parseFades / asFadeMeta', () => {
  it('parses one entry per valid track:<dbId>:fade key, ignoring crossfade + malformed', () => {
    const sceneData = {
      'track:a:fade': { direction: 'in', gesture: 'volume', sourceTrackDbId: 'sa', sourceSceneId: 'to', sourceName: 'Vox', soundLabel: 'P', sliderPos: 0.5 },
      'track:b:fade': { direction: 'out', gesture: 'build', sourceTrackDbId: 'sb', sourceSceneId: 'from', sourceName: 'Flute', soundLabel: 'Q', sliderPos: 0.3 },
      'track:c:crossfade': { groupId: 'g', slot: 'origin', partnerDbId: 'd' }, // not a fade
      'track:e:fade': { direction: 'sideways' }, // malformed direction
      'panelTrackOrder': ['a', 'b'],
    };
    const fades = parseFades(sceneData);
    expect(fades.map((f) => f.dbId).sort()).toEqual(['a', 'b']);
    const a = fades.find((f) => f.dbId === 'a')!;
    expect(a.meta).toMatchObject({ direction: 'in', gesture: 'volume', sourceName: 'Vox', sliderPos: 0.5 });
  });

  it('asFadeMeta rejects bad direction/gesture and defaults sliderPos', () => {
    expect(asFadeMeta({ direction: 'in', gesture: 'nope' })).toBeNull();
    expect(asFadeMeta({ direction: 'up', gesture: 'volume' })).toBeNull();
    expect(asFadeMeta(null)).toBeNull();
    const ok = asFadeMeta({ direction: 'out', gesture: 'build' });
    expect(ok).toMatchObject({ direction: 'out', gesture: 'build', sliderPos: 0.5, sourceName: '' });
  });
});

describe('buildFadeVolumeCurve — a fade is half a crossfade', () => {
  it('volume fade-out equals the crossfade ORIGIN curve; fade-in equals TARGET', () => {
    const xf = buildCrossfadeVolumeCurves(4, 120, 0.5);
    expect(buildFadeVolumeCurve(4, 120, 'out', 0.5, 'volume')).toEqual(xf.origin);
    expect(buildFadeVolumeCurve(4, 120, 'in', 0.5, 'volume')).toEqual(xf.target);
  });

  it('volume fade-in rises from the floor to unity; fade-out falls to the floor', () => {
    const inC = buildFadeVolumeCurve(4, 120, 'in', 0.5, 'volume');
    expect(inC[0].db).toBeLessThan(-30);
    expect(inC[inC.length - 1].db).toBeCloseTo(0, 1);
    const outC = buildFadeVolumeCurve(4, 120, 'out', 0.5, 'volume');
    expect(outC[0].db).toBeCloseTo(0, 1);
    expect(outC[outC.length - 1].db).toBeLessThan(-30);
  });

  it('build gesture is flat at unity (the notes carry the fade, no level ramp)', () => {
    const c = buildFadeVolumeCurve(4, 120, 'in', 0.5, 'build');
    expect(c).toHaveLength(2);
    expect(c.every((p) => p.db === 0)).toBe(true);
    expect(c[c.length - 1].time).toBeCloseTo(8, 2); // (4*4*60)/120
  });

  it('sliderPos moves the volume crossover later in time', () => {
    const early = buildFadeVolumeCurve(4, 120, 'in', 0.2, 'volume', 20);
    const late = buildFadeVolumeCurve(4, 120, 'in', 0.8, 'volume', 20);
    // At the same early time index, an earlier crossover is already louder.
    expect(early[4].db).toBeGreaterThan(late[4].db);
  });
});

describe('defaultFadeGesture — textural → volume, articulated → build', () => {
  it('textural roles default to volume', () => {
    for (const r of ['pads', 'strings', 'atmospheres', 'PADS', 'atmosphere']) {
      expect(defaultFadeGesture(r)).toBe('volume');
    }
  });
  it('articulated / unknown / empty roles default to build', () => {
    for (const r of ['lead', 'bass', 'drums', 'winds', 'vocals', 'unknownrole', '', null, undefined]) {
      expect(defaultFadeGesture(r)).toBe('build');
    }
  });
});

describe('FadeModal', () => {
  it('buckets orphans by role-diff (origin-only → out, target-only → in; shared hidden)', async () => {
    const host = makeHost(
      [
        { dbId: 'k', name: 'Keys', role: 'keys', prompt: 'warm rhodes' },
        { dbId: 'f', name: 'Flute', role: 'winds', prompt: 'airy flute' },
        { dbId: 'b', name: 'Bass', role: 'bass' }, // shared role → hidden
      ],
      [
        { dbId: 'v', name: 'Vocals', role: 'vocals', prompt: 'lead vox' },
        { dbId: 'b2', name: 'Bass2', role: 'bass' }, // shared role → hidden
      ],
    );
    render(
      <FadeModal host={host} open fromSceneId="from" toSceneId="to" onClose={() => {}} onCreate={jest.fn(async () => {})} />,
    );
    await waitFor(() => expect(screen.getByTestId('fade-modal-fade-out-list')).toBeTruthy());
    expect(listValues('fade-modal-fade-out-list')).toEqual(['k', 'f']); // origin-only
    expect(listValues('fade-modal-fade-in-list')).toEqual(['v']); // target-only
    // Bass (shared) appears in neither.
    expect(screen.queryByTestId('fade-modal-option-b')).toBeNull();
    expect(screen.queryByTestId('fade-modal-option-b2')).toBeNull();
  });

  it('labels rows prompt-first with role + short id + the auto gesture', async () => {
    const host = makeHost(
      [{ dbId: 'p', name: 'Pad', role: 'pads', prompt: 'lush analog pad' }],
      [],
    );
    render(
      <FadeModal host={host} open fromSceneId="from" toSceneId="to" onClose={() => {}} onCreate={jest.fn(async () => {})} />,
    );
    await waitFor(() => expect(screen.getByTestId('fade-modal-option-p')).toBeTruthy());
    const row = screen.getByTestId('fade-modal-option-p');
    expect(row.textContent).toContain('lush analog pad'); // prompt is the primary label
    expect(row.textContent).toContain('pads');
    expect(row.textContent).toContain('volume'); // pads → volume gesture, shown read-only
  });

  it('hands selection + direction + the role-derived gesture to onCreate', async () => {
    const host = makeHost(
      [{ dbId: 'f', name: 'Flute', role: 'winds', prompt: 'airy flute' }], // articulated → build
      [{ dbId: 'v', name: 'Vocals', role: 'vocals', prompt: 'lead vox' }],
    );
    const onCreate = jest.fn(async () => {});
    render(
      <FadeModal host={host} open fromSceneId="from" toSceneId="to" onClose={() => {}} onCreate={onCreate} />,
    );
    await waitFor(() => expect(screen.getByTestId('fade-modal-option-f')).toBeTruthy());
    // Default selection = first orphan (the fade-out flute). It is made after the list is shown.
    await waitFor(() => expect((screen.getByTestId('fade-modal-confirm') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('fade-modal-confirm'));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreate).toHaveBeenCalledWith(
      { dbId: 'f', name: 'Flute', role: 'winds' },
      'out',
      'build',
    );
  });

  it('selecting the fade-in vocal yields direction "in"', async () => {
    const host = makeHost(
      [{ dbId: 'f', name: 'Flute', role: 'winds' }],
      [{ dbId: 'v', name: 'Vocals', role: 'vocals' }],
    );
    const onCreate = jest.fn(async () => {});
    render(
      <FadeModal host={host} open fromSceneId="from" toSceneId="to" onClose={() => {}} onCreate={onCreate} />,
    );
    await waitFor(() => expect(screen.getByTestId('fade-modal-option-v')).toBeTruthy());
    fireEvent.click(screen.getByTestId('fade-modal-option-v'));
    fireEvent.click(screen.getByTestId('fade-modal-confirm'));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreate).toHaveBeenCalledWith({ dbId: 'v', name: 'Vocals', role: 'vocals' }, 'in', 'build');
  });

  it('hides already-used sources via excludeSourceDbIds', async () => {
    const host = makeHost(
      [{ dbId: 'k', name: 'Keys', role: 'keys' }, { dbId: 'f', name: 'Flute', role: 'winds' }],
      [],
    );
    render(
      <FadeModal
        host={host}
        open
        fromSceneId="from"
        toSceneId="to"
        excludeSourceDbIds={['k']}
        onClose={() => {}}
        onCreate={jest.fn(async () => {})}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('fade-modal-fade-out-list')).toBeTruthy());
    expect(listValues('fade-modal-fade-out-list')).toEqual(['f']); // k excluded
  });

  it('shows an empty state + disabled confirm when every role has a counterpart', async () => {
    const host = makeHost(
      [{ dbId: 'b', name: 'Bass', role: 'bass' }],
      [{ dbId: 'b2', name: 'Bass2', role: 'bass' }],
    );
    render(
      <FadeModal host={host} open fromSceneId="from" toSceneId="to" onClose={() => {}} onCreate={jest.fn(async () => {})} />,
    );
    await waitFor(() => expect(screen.getByTestId('fade-modal-empty')).toBeTruthy());
    expect((screen.getByTestId('fade-modal-confirm') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('FadeTrackRow', () => {
  function renderRow(over: Partial<Parameters<typeof FadeTrackRow>[0]> = {}) {
    const props = {
      layer: fadeLayer(),
      direction: 'in' as const,
      gesture: 'volume' as const,
      onMuteToggle: jest.fn(),
      onSoloToggle: jest.fn(),
      onVolumeChange: jest.fn(),
      onPanChange: jest.fn(),
      onDelete: jest.fn(),
      ...over,
    };
    render(<FadeTrackRow {...props} />);
    return props;
  }

  it('renders one locked row + a slider, omitting sound/generation controls', () => {
    renderRow();
    expect(screen.getByTestId('fade-track-row')).toBeTruthy();
    expect(screen.getByTestId('fade-slider')).toBeTruthy();
    expect(screen.queryByTestId('sdk-generate-button')).toBeNull();
    expect(screen.queryByTestId('sdk-shuffle-button')).toBeNull();
    expect(screen.queryAllByTestId('sdk-delete-button')).toHaveLength(0);
    expect(screen.getByTestId('fade-delete-button')).toBeTruthy();
  });

  it('shows the direction badge (in vs out)', () => {
    renderRow({ direction: 'in' });
    expect(screen.getByTestId('fade-direction-badge').textContent).toContain('Fade in');
  });

  it('shows "Fade out" for an outgoing fade', () => {
    renderRow({ direction: 'out' });
    expect(screen.getByTestId('fade-direction-badge').textContent).toContain('Fade out');
  });

  it('renders the slider read-only when onSliderChange is omitted', () => {
    renderRow();
    expect((screen.getByTestId('fade-slider') as HTMLInputElement).disabled).toBe(true);
  });

  it('renders the slider live when onSliderChange is provided', () => {
    renderRow({ onSliderChange: jest.fn() });
    expect((screen.getByTestId('fade-slider') as HTMLInputElement).disabled).toBe(false);
  });

  it('deletes only after confirmation', () => {
    const { onDelete } = renderRow();
    fireEvent.click(screen.getByTestId('fade-delete-button'));
    expect(onDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('fade-delete-confirm-confirm'));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });
});
