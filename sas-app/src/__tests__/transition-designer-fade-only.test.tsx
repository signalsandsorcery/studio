/**
 * TransitionDesigner FADE-ONLY mode (group families like bass) — exercised
 * through the SHIPPED SDK dist. Omitting `onCreateCrossfade` switches the
 * index-paired board to two stacked one-sided sections (origin subjects fade
 * out, target subjects fade in); `mapColumnSubjects` collapses a column's
 * tracks into group subjects. The paired board's behavior is pinned by the
 * sibling transition-designer.test.tsx and must be unaffected.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { TransitionDesigner } from '@signalsandsorcery/plugin-sdk';
import type { PluginHost, SceneFamilyTrack } from '@signalsandsorcery/plugin-sdk';

function makeHost(opts: {
  origin: SceneFamilyTrack[];
  target: SceneFamilyTrack[];
  sceneNames?: Record<string, string>;
}): PluginHost {
  return {
    listSceneFamilyTracks: jest.fn(async (id: string) =>
      id === 'from' ? opts.origin : id === 'to' ? opts.target : [],
    ),
    getSceneName: jest.fn(async (id: string) => opts.sceneNames?.[id] ?? null),
    getSceneData: jest.fn(async () => null),
    setSceneData: jest.fn(async () => {}),
    showToast: jest.fn(),
  } as unknown as PluginHost;
}

function renderFadeOnlyBoard(opts: {
  host: PluginHost;
  onCreateFade?: (...args: unknown[]) => Promise<void>;
  mapColumnSubjects?: (sceneId: string, tracks: SceneFamilyTrack[]) => Promise<SceneFamilyTrack[]>;
  excludeSourceDbIds?: readonly string[];
}): void {
  render(
    <TransitionDesigner
      host={opts.host}
      fromSceneId="from"
      toSceneId="to"
      transitionSceneId="trans"
      excludeSourceDbIds={opts.excludeSourceDbIds}
      // No onCreateCrossfade → fade-only board.
      onCreateFade={(opts.onCreateFade ?? (async () => {})) as never}
      mapColumnSubjects={opts.mapColumnSubjects as never}
    />,
  );
}

describe('TransitionDesigner — fade-only mode', () => {
  it('renders two one-sided sections and NEVER a crossfade row, even with both columns occupied', async () => {
    const host = makeHost({
      origin: [{ dbId: 'o1', name: 'Bassline A', role: 'bass' }],
      target: [{ dbId: 't1', name: 'Bassline B', role: 'bass' }],
    });
    renderFadeOnlyBoard({ host });

    await waitFor(() =>
      expect(screen.getByTestId('transition-designer-fade-out-section')).toBeTruthy(),
    );
    expect(screen.getByTestId('transition-designer-fade-in-section')).toBeTruthy();
    // Index-paired columns would have typed this 'Crossfade'; fade-only never does.
    const badges = Array.from(document.querySelectorAll('[data-testid^="transition-designer-type-"]'));
    expect(badges).toHaveLength(2);
    expect(badges.map((b) => b.textContent)).toEqual(['Fade out', 'Fade in']);
    // No pairing affordances: no drag gaps, no draft writes on mount.
    expect(document.querySelector('[data-testid*="-insert-gap-"]')).toBeNull();
    expect(host.setSceneData).not.toHaveBeenCalled();
  });

  it('Create dispatches onCreateFade with the section direction', async () => {
    const host = makeHost({
      origin: [{ dbId: 'o1', name: 'Bassline A', role: 'bass' }],
      target: [{ dbId: 't1', name: 'Bassline B', role: 'bass' }],
    });
    const onCreateFade = jest.fn(async (..._args: unknown[]) => {});
    renderFadeOnlyBoard({ host, onCreateFade });

    await waitFor(() => expect(screen.getByTestId('transition-designer-create-0')).toBeTruthy());
    fireEvent.click(screen.getByTestId('transition-designer-create-0'));
    await waitFor(() => expect(onCreateFade).toHaveBeenCalledTimes(1));
    expect(onCreateFade.mock.calls[0][0]).toEqual({ dbId: 'o1', name: 'Bassline A', role: 'bass' });
    expect(onCreateFade.mock.calls[0][1]).toBe('out');

    fireEvent.click(screen.getByTestId('transition-designer-create-1'));
    await waitFor(() => expect(onCreateFade).toHaveBeenCalledTimes(2));
    expect(onCreateFade.mock.calls[1][0]).toEqual({ dbId: 't1', name: 'Bassline B', role: 'bass' });
    expect(onCreateFade.mock.calls[1][1]).toBe('in');
  });

  it('mapColumnSubjects collapses a column into group subjects', async () => {
    const host = makeHost({
      origin: [
        { dbId: 'g1-v0', name: 'bass-1-v0', role: 'bass' },
        { dbId: 'g1-v1', name: 'bass-1-v1', role: 'bass' },
      ],
      target: [],
    });
    const mapColumnSubjects = jest.fn(async (_sceneId: string, tracks: SceneFamilyTrack[]) =>
      tracks.length > 0
        ? [{ dbId: 'g1-v0', name: `Bassline (${tracks.length} voices)`, role: 'bass' }]
        : [],
    );
    renderFadeOnlyBoard({ host, mapColumnSubjects });

    await waitFor(() =>
      expect(screen.getByTestId('transition-designer-subject-g1-v0')).toBeTruthy(),
    );
    // Two voice tracks → ONE subject cell, labeled by the mapper.
    expect(document.querySelectorAll('[data-testid^="transition-designer-subject-"]')).toHaveLength(1);
    expect(screen.getByTestId('transition-designer-subject-g1-v0').textContent).toContain(
      'Bassline (2 voices)',
    );
    expect(mapColumnSubjects).toHaveBeenCalledWith('from', expect.any(Array));
    expect(mapColumnSubjects).toHaveBeenCalledWith('to', expect.any(Array));
  });

  it('Create all fires every eligible fade row', async () => {
    const host = makeHost({
      origin: [
        { dbId: 'o1', name: 'A', role: 'bass' },
        { dbId: 'o2', name: 'B', role: 'bass' },
      ],
      target: [{ dbId: 't1', name: 'C', role: 'bass' }],
    });
    const onCreateFade = jest.fn(async (..._args: unknown[]) => {});
    renderFadeOnlyBoard({ host, onCreateFade });

    await waitFor(() =>
      expect(screen.getByTestId('transition-designer-create-all').textContent).toContain('(3)'),
    );
    fireEvent.click(screen.getByTestId('transition-designer-create-all'));
    await waitFor(() => expect(onCreateFade).toHaveBeenCalledTimes(3));
    const dirs = onCreateFade.mock.calls.map((c) => c[1]);
    expect(dirs.filter((d) => d === 'out')).toHaveLength(2);
    expect(dirs.filter((d) => d === 'in')).toHaveLength(1);
  });

  it('hides subjects already consumed by a committed fade', async () => {
    const host = makeHost({
      origin: [
        { dbId: 'o1', name: 'A', role: 'bass' },
        { dbId: 'o2', name: 'B', role: 'bass' },
      ],
      target: [],
    });
    renderFadeOnlyBoard({ host, excludeSourceDbIds: ['o1'] });

    await waitFor(() => expect(screen.getByTestId('transition-designer-subject-o2')).toBeTruthy());
    expect(screen.queryByTestId('transition-designer-subject-o1')).toBeNull();
  });

  it('a failed create surfaces a row error and unlocks the row', async () => {
    const host = makeHost({
      origin: [{ dbId: 'o1', name: 'A', role: 'bass' }],
      target: [],
    });
    const onCreateFade = jest.fn(async () => {
      throw new Error('Not enough track slots for this fade (needs 3).');
    });
    renderFadeOnlyBoard({ host, onCreateFade });

    await waitFor(() => expect(screen.getByTestId('transition-designer-create-0')).toBeTruthy());
    fireEvent.click(screen.getByTestId('transition-designer-create-0'));
    await waitFor(() =>
      expect(screen.getByTestId('transition-designer-row-error-0').textContent).toContain(
        'Not enough track slots',
      ),
    );
    // Row unlocked — Create renders again.
    expect(screen.getByTestId('transition-designer-create-0')).toBeTruthy();
  });
});
