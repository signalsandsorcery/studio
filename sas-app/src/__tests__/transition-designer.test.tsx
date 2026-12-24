/**
 * TransitionDesigner — the per-panel transition staging board, rendered INLINE as
 * a toggled panel view (NOT a modal), exercised through the SHIPPED SDK dist
 * exactly as the synth/drum/instrument panels consume it.
 *
 * Two layers:
 *  - pure slot/row math (transition-designer-meta): reconcile against the pool,
 *    zip columns into typed rows, normalize for persistence, and the concurrency
 *    keys (rowKey / dbIdsFromKeys).
 *  - the component: self-fetches A/B family tracks via host.listSceneFamilyTracks,
 *    derives the transition type per aligned row, dispatches per-row Create to the
 *    panel's existing onCreateCrossfade / onCreateFade CONCURRENTLY (and "Create
 *    all"), hides consumed sources, restores + persists the staged draft.
 *
 * sas-app has no jest-dom, so assertions use plain DOM (truthiness, textContent,
 * getAttribute, .disabled) and jest mock matchers.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import {
  TransitionDesigner,
  rowType,
  reconcileSlots,
  buildRowSlots,
  normalizeSlots,
  asTransitionDesignerDraft,
  padPair,
  slotsEqual,
  rowKey,
  dbIdsFromKeys,
  TRANSITION_DESIGNER_DRAFT_KEY,
  soundIdentity,
} from '@signalsandsorcery/plugin-sdk';
import type { PluginHost, SceneFamilyTrack } from '@signalsandsorcery/plugin-sdk';

// ============================================================================
// Pure helpers (no DOM)
// ============================================================================

describe('transition-designer-meta (pure slot/row math)', () => {
  it('rowType derives the transition from which slots are filled', () => {
    expect(rowType(true, true)).toBe('crossfade');
    expect(rowType(true, false)).toBe('fade-out');
    expect(rowType(false, true)).toBe('fade-in');
    expect(rowType(false, false)).toBeNull();
  });

  it('reconcileSlots keeps present ids in order, keeps blanks, drops absent + dups, appends new', () => {
    expect(reconcileSlots(['o1', 'o9', null, 'o1'], ['o1', 'o2'])).toEqual(['o1', null, 'o2']);
    expect(reconcileSlots(undefined, ['a', 'b'])).toEqual(['a', 'b']);
    expect(reconcileSlots(['x', null], [])).toEqual([null]);
  });

  it('buildRowSlots zips index-aligned columns and types each row', () => {
    expect(buildRowSlots(['o1', 'o2', null], ['t1', null])).toEqual([
      { originId: 'o1', targetId: 't1', type: 'crossfade' },
      { originId: 'o2', targetId: null, type: 'fade-out' },
      { originId: null, targetId: null, type: null },
    ]);
  });

  it('normalizeSlots drops all-blank rows and trims trailing blanks per column', () => {
    expect(normalizeSlots(['o1', null, 'o2'], ['t1', null, null])).toEqual({
      originOrder: ['o1', 'o2'],
      targetOrder: ['t1'],
    });
  });

  it('asTransitionDesignerDraft narrows valid drafts and rejects junk', () => {
    expect(asTransitionDesignerDraft({ originOrder: ['a', null], targetOrder: ['b'] })).toEqual({
      originOrder: ['a', null],
      targetOrder: ['b'],
      rowEffects: {},
    });
    expect(asTransitionDesignerDraft({ originOrder: ['a', 5, {}], targetOrder: 'nope' })).toEqual({
      originOrder: ['a'],
      targetOrder: [],
      rowEffects: {},
    });
    expect(asTransitionDesignerDraft(null)).toBeNull();
  });

  it('padPair / slotsEqual keep columns aligned for rendering', () => {
    expect(padPair(['o1', 'o2'], ['t1'])).toEqual([
      ['o1', 'o2'],
      ['t1', null],
    ]);
    expect(slotsEqual(['a', null], ['a', null])).toBe(true);
    expect(slotsEqual(['a'], ['a', null])).toBe(false);
  });

  it('rowKey is a stable per-source key; dbIdsFromKeys recovers the locked sources', () => {
    expect(rowKey({ originId: 'o', targetId: 't', type: 'crossfade' })).toBe('xf:o|t');
    expect(rowKey({ originId: 'o', targetId: null, type: 'fade-out' })).toBe('fo:o');
    expect(rowKey({ originId: null, targetId: 't', type: 'fade-in' })).toBe('fi:t');
    expect(rowKey({ originId: null, targetId: null, type: null })).toBeNull();
    expect(dbIdsFromKeys(['xf:o1|t1', 'fo:o2', 'fi:t2'])).toEqual(new Set(['o1', 't1', 'o2', 't2']));
    expect(dbIdsFromKeys([])).toEqual(new Set());
  });
});

// ============================================================================
// Component
// ============================================================================

function makeHost(opts: {
  origin: SceneFamilyTrack[];
  target: SceneFamilyTrack[];
  draft?: unknown;
  sceneNames?: Record<string, string>;
}): PluginHost {
  return {
    listSceneFamilyTracks: jest.fn(async (id: string) =>
      id === 'from' ? opts.origin : id === 'to' ? opts.target : [],
    ),
    getSceneName: jest.fn(async (id: string) => opts.sceneNames?.[id] ?? null),
    getSceneData: jest.fn(async () => opts.draft ?? null),
    setSceneData: jest.fn(async () => {}),
    showToast: jest.fn(),
  } as unknown as PluginHost;
}

const NOOP_CREATE = (): Promise<void> => Promise.resolve();

/** Render the inline board (no open/onClose — the panel mounts it conditionally). */
function renderBoard(opts: {
  host: PluginHost;
  excludeSourceDbIds?: readonly string[];
  onCreateCrossfade?: (...args: unknown[]) => Promise<void>;
  onCreateFade?: (...args: unknown[]) => Promise<void>;
}): void {
  render(
    <TransitionDesigner
      host={opts.host}
      fromSceneId="from"
      toSceneId="to"
      transitionSceneId="trans"
      excludeSourceDbIds={opts.excludeSourceDbIds}
      onCreateCrossfade={(opts.onCreateCrossfade ?? NOOP_CREATE) as never}
      onCreateFade={(opts.onCreateFade ?? NOOP_CREATE) as never}
    />,
  );
}

/** data-values of the filled cells in one column, in DOM (row) order. */
function cellOrder(col: 'origin' | 'target'): (string | null)[] {
  return Array.from(
    document.querySelectorAll(`[data-testid^="transition-designer-${col}-cell-"]`),
  ).map((el) => el.getAttribute('data-value'));
}

describe('TransitionDesigner', () => {
  it('renders index-aligned crossfade rows and dispatches Create to onCreateCrossfade', async () => {
    const host = makeHost({
      origin: [{ dbId: 'o1', name: 'Kick', role: 'kicks' }],
      target: [{ dbId: 't1', name: 'Snare', role: 'snare' }],
    });
    const onCreateCrossfade = jest.fn(async () => {});
    renderBoard({ host, onCreateCrossfade });

    await waitFor(() => expect(screen.getByTestId('transition-designer-create-0')).toBeTruthy());
    expect(screen.getByTestId('transition-designer-type-0').textContent).toContain('Crossfade');
    // Mounting must NOT write a draft (only explicit edits persist).
    expect(host.setSceneData).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('transition-designer-create-0'));
    await waitFor(() => expect(onCreateCrossfade).toHaveBeenCalledTimes(1));
    expect(onCreateCrossfade).toHaveBeenCalledWith(
      { dbId: 'o1', name: 'Kick', role: 'kicks' },
      { dbId: 't1', name: 'Snare', role: 'snare' },
      expect.anything()
    );
  });

  it('an origin-only row fades out (build gesture); a target-only row fades in (volume gesture)', async () => {
    const fadeOutHost = makeHost({ origin: [{ dbId: 'o1', name: 'Hats', role: 'hats' }], target: [] });
    const onCreateFadeOut = jest.fn(async () => {});
    const { unmount } = render(
      <TransitionDesigner
        host={fadeOutHost}
        fromSceneId="from"
        toSceneId="to"
        transitionSceneId="trans"
        onCreateCrossfade={NOOP_CREATE as never}
        onCreateFade={onCreateFadeOut as never}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('transition-designer-type-0').textContent).toContain('Fade out'));
    fireEvent.click(screen.getByTestId('transition-designer-create-0'));
    await waitFor(() => expect(onCreateFadeOut).toHaveBeenCalledTimes(1));
    expect(onCreateFadeOut).toHaveBeenCalledWith({ dbId: 'o1', name: 'Hats', role: 'hats' }, 'out', 'build', expect.anything());
    unmount();

    const fadeInHost = makeHost({ origin: [], target: [{ dbId: 't1', name: 'Pad', role: 'pads' }] });
    const onCreateFadeIn = jest.fn(async () => {});
    renderBoard({ host: fadeInHost, onCreateFade: onCreateFadeIn });
    await waitFor(() => expect(screen.getByTestId('transition-designer-type-0').textContent).toContain('Fade in'));
    fireEvent.click(screen.getByTestId('transition-designer-create-0'));
    await waitFor(() => expect(onCreateFadeIn).toHaveBeenCalledTimes(1));
    expect(onCreateFadeIn).toHaveBeenCalledWith({ dbId: 't1', name: 'Pad', role: 'pads' }, 'in', 'volume', expect.anything());
  });

  it('hides sources already consumed by a committed crossfade/fade', async () => {
    const host = makeHost({
      origin: [
        { dbId: 'o1', name: 'A', role: 'bass' },
        { dbId: 'o2', name: 'B', role: 'bass' },
      ],
      target: [
        { dbId: 't1', name: 'C', role: 'bass' },
        { dbId: 't2', name: 'D', role: 'bass' },
      ],
    });
    renderBoard({ host, excludeSourceDbIds: ['o1', 't1'] });
    await waitFor(() => expect(screen.getByTestId('transition-designer-row-0')).toBeTruthy());
    expect(cellOrder('origin')).toEqual(['o2']);
    expect(cellOrder('target')).toEqual(['t2']);
  });

  it('restores the staged column order from a persisted draft', async () => {
    const host = makeHost({
      origin: [
        { dbId: 'o1', name: 'A', role: 'keys' },
        { dbId: 'o2', name: 'B', role: 'keys' },
      ],
      target: [
        { dbId: 't1', name: 'C', role: 'keys' },
        { dbId: 't2', name: 'D', role: 'keys' },
      ],
      draft: { originOrder: ['o2', 'o1'], targetOrder: ['t1', 't2'] },
    });
    renderBoard({ host });
    await waitFor(() => expect(screen.getByTestId('transition-designer-row-1')).toBeTruthy());
    expect(host.getSceneData).toHaveBeenCalledWith('trans', TRANSITION_DESIGNER_DRAFT_KEY);
    expect(cellOrder('origin')).toEqual(['o2', 'o1']);
    expect(cellOrder('target')).toEqual(['t1', 't2']);
  });

  it('persists the draft to the transition scene when a gap is inserted', async () => {
    const host = makeHost({
      origin: [{ dbId: 'o1', name: 'Kick', role: 'kicks' }],
      target: [{ dbId: 't1', name: 'Snare', role: 'snare' }],
    });
    renderBoard({ host });
    await waitFor(() => expect(screen.getByTestId('transition-designer-origin-insert-gap-0')).toBeTruthy());
    fireEvent.click(screen.getByTestId('transition-designer-origin-insert-gap-0'));

    await waitFor(() => expect(host.setSceneData).toHaveBeenCalled());
    const call = (host.setSceneData as jest.Mock).mock.calls.at(-1);
    expect(call?.[0]).toBe('trans');
    expect(call?.[1]).toBe(TRANSITION_DESIGNER_DRAFT_KEY);
    expect(call?.[2]).toEqual({ originOrder: [null, 'o1'], targetOrder: ['t1'], rowEffects: {} });
  });

  it('shows an empty state when neither scene has tracks for this panel', async () => {
    const host = makeHost({ origin: [], target: [] });
    renderBoard({ host });
    await waitFor(() => expect(screen.getByTestId('transition-designer-empty')).toBeTruthy());
  });

  it('runs creates concurrently — a second row starts before the first resolves', async () => {
    const gates: Array<() => void> = [];
    // Each create returns a promise we resolve manually, so both stay in flight.
    const onCreateCrossfade = jest.fn(() => new Promise<void>((res) => gates.push(res)));
    const host = makeHost({
      origin: [
        { dbId: 'o1', name: 'A', role: 'bass' },
        { dbId: 'o2', name: 'B', role: 'bass' },
      ],
      target: [
        { dbId: 't1', name: 'C', role: 'bass' },
        { dbId: 't2', name: 'D', role: 'bass' },
      ],
    });
    renderBoard({ host, onCreateCrossfade: onCreateCrossfade as never });
    await waitFor(() => expect(screen.getByTestId('transition-designer-create-1')).toBeTruthy());

    // Fire row 0, then row 1 — the first is still pending (its gate isn't resolved).
    fireEvent.click(screen.getByTestId('transition-designer-create-0'));
    fireEvent.click(screen.getByTestId('transition-designer-create-1'));

    // Both invoked while neither has resolved → no global lock, genuinely concurrent.
    await waitFor(() => expect(onCreateCrossfade).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('transition-designer-creating-count').textContent).toContain('2 creating');

    gates.forEach((g) => g()); // let them finish so React settles
    await waitFor(() =>
      expect(screen.queryByTestId('transition-designer-creating-count')).toBeNull(),
    );
  });

  it('"Create all" fires every eligible row (crossfade + fade) at once', async () => {
    const onCreateCrossfade = jest.fn(async () => {});
    const onCreateFade = jest.fn(async () => {});
    const host = makeHost({
      origin: [
        { dbId: 'o1', name: 'A', role: 'bass' },
        { dbId: 'o2', name: 'B', role: 'keys' },
      ],
      target: [{ dbId: 't1', name: 'C', role: 'bass' }],
    });
    // rows after padding: (o1,t1) crossfade, (o2,null) fade-out.
    renderBoard({ host, onCreateCrossfade, onCreateFade });
    await waitFor(() => expect(screen.getByTestId('transition-designer-create-all')).toBeTruthy());
    expect(screen.getByTestId('transition-designer-create-all').textContent).toContain('(2)');

    fireEvent.click(screen.getByTestId('transition-designer-create-all'));
    await waitFor(() => {
      expect(onCreateCrossfade).toHaveBeenCalledTimes(1);
      expect(onCreateFade).toHaveBeenCalledTimes(1);
    });
    expect(onCreateCrossfade).toHaveBeenCalledWith(
      { dbId: 'o1', name: 'A', role: 'bass' },
      { dbId: 't1', name: 'C', role: 'bass' },
      expect.anything()
    );
    expect(onCreateFade).toHaveBeenCalledWith({ dbId: 'o2', name: 'B', role: 'keys' }, 'out', 'build', expect.anything());
  });

  it('with onCreateAudioTransition, a one-sided row offers an effect selector and dispatches the chosen effect', async () => {
    const onCreateFade = jest.fn(async () => {});
    const onCreateAudioTransition = jest.fn(async () => {});
    const host = makeHost({ origin: [{ dbId: 'o1', name: 'Conga', role: undefined }], target: [] });
    render(
      <TransitionDesigner
        host={host}
        fromSceneId="from"
        toSceneId="to"
        transitionSceneId="trans"
        onCreateCrossfade={NOOP_CREATE as never}
        onCreateFade={onCreateFade as never}
        onCreateAudioTransition={onCreateAudioTransition as never}
      />,
    );
    // Origin-only row → fade-out, but with audio effects it renders a <select>.
    await waitFor(() => expect(screen.getByTestId('transition-designer-effect-0')).toBeTruthy());
    fireEvent.change(screen.getByTestId('transition-designer-effect-0'), { target: { value: 'stutter' } });
    fireEvent.click(screen.getByTestId('transition-designer-create-0'));
    await waitFor(() => expect(onCreateAudioTransition).toHaveBeenCalledTimes(1));
    expect(onCreateAudioTransition).toHaveBeenCalledWith(
      { dbId: 'o1', name: 'Conga', role: undefined },
      'out',
      'stutter'
    );
    expect(onCreateFade).not.toHaveBeenCalled();
  });

  it('with the effect left at "fade", a one-sided audio row still dispatches onCreateFade', async () => {
    const onCreateFade = jest.fn(async () => {});
    const onCreateAudioTransition = jest.fn(async () => {});
    const host = makeHost({ origin: [], target: [{ dbId: 't1', name: 'Break', role: undefined }] });
    render(
      <TransitionDesigner
        host={host}
        fromSceneId="from"
        toSceneId="to"
        transitionSceneId="trans"
        onCreateCrossfade={NOOP_CREATE as never}
        onCreateFade={onCreateFade as never}
        onCreateAudioTransition={onCreateAudioTransition as never}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('transition-designer-effect-0')).toBeTruthy());
    fireEvent.click(screen.getByTestId('transition-designer-create-0'));
    await waitFor(() => expect(onCreateFade).toHaveBeenCalledTimes(1));
    expect(onCreateFade).toHaveBeenCalledWith({ dbId: 't1', name: 'Break', role: undefined }, 'in', 'build', expect.anything());
    expect(onCreateAudioTransition).not.toHaveBeenCalled();
  });
});

describe('soundIdentity (state-aware transition drift detection)', () => {
  it('distinguishes presets by STATE, not name — catches same-name param tweaks', () => {
    const organ = soundIdentity({ kind: 'preset', state: 'AAAA', label: 'Organ' });
    const tweaked = soundIdentity({ kind: 'preset', state: 'BBBB', label: 'Organ' }); // same name, edited
    const sameStateDiffName = soundIdentity({ kind: 'preset', state: 'AAAA', label: 'Whatever' });
    expect(organ).not.toBe(tweaked); // drift detected despite identical preset name
    expect(organ).toBe(sameStateDiffName); // identity is state-derived, not name-derived
    expect(organ.startsWith('p:')).toBe(true);
  });

  it('uses samplePath for samples, id+zones for instruments, empty for no sound', () => {
    expect(soundIdentity({ kind: 'sample', samplePath: '/a/kick.wav', label: 'kick' })).toBe('s:/a/kick.wav');
    const i1 = soundIdentity({ kind: 'instrument', displayName: 'Piano', instrumentId: 'x', zones: [{ z: 1 }] as never, label: 'Piano' });
    const i2 = soundIdentity({ kind: 'instrument', displayName: 'Piano', instrumentId: 'x', zones: [{ z: 2 }] as never, label: 'Piano' });
    expect(i1).not.toBe(i2); // a zone edit is detected
    expect(soundIdentity(null)).toBe('');
    expect(soundIdentity(undefined)).toBe('');
  });
});
