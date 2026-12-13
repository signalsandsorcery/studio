/**
 * SDK crossfade components, exercised through the SHIPPED dist exactly as the
 * synth panel consumes them (@signalsandsorcery/plugin-sdk file: dep):
 *
 *  - CrossfadeModal: loads the origin/target scenes' family tracks via
 *    host.listSceneFamilyTracks, filters the target dropdown to the origin's
 *    role (same-role pairing), and hands both selections to onCreate.
 *  - CrossfadeTrackRow: two stacked locked layers + a read-only slider, the
 *    sound/generation controls omitted, a single pair-level delete behind a
 *    confirm, and group mute.
 *
 * sas-app has no jest-dom, so assertions use plain DOM (truthiness, .disabled).
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CrossfadeModal, CrossfadeTrackRow, parseCrossfadePairs, EQUAL_POWER_GAIN, buildCrossfadeInpaintPrompt, buildCrossfadeVolumeCurves } from '@signalsandsorcery/plugin-sdk';
import type { PluginHost, SceneFamilyTrack, CrossfadeLayer } from '@signalsandsorcery/plugin-sdk';

function makeHost(origin: SceneFamilyTrack[], target: SceneFamilyTrack[]): PluginHost {
  return {
    listSceneFamilyTracks: jest.fn(async (sceneId: string) =>
      sceneId === 'from' ? origin : sceneId === 'to' ? target : [],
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

function layer(over: Partial<CrossfadeLayer>): CrossfadeLayer {
  return {
    trackId: 't',
    name: 'n',
    role: 'bass',
    sourceName: 'Source',
    soundLabel: 'Preset',
    runtimeState: { muted: false, solo: false, volume: 0.707, pan: 0 },
    ...over,
  };
}

describe('CrossfadeModal', () => {
  it('lists every target track regardless of role (cross-role) and fires onCreate', async () => {
    const host = makeHost(
      [{ dbId: 'o1', name: 'Bells', role: 'bells' }],
      [
        { dbId: 't1', name: 'Chimes', role: 'chimes' }, // different role — must still be offered
        { dbId: 't2', name: 'Pad', role: 'pads' },
      ],
    );
    const onCreate = jest.fn(async () => {});
    render(
      <CrossfadeModal host={host} open fromSceneId="from" toSceneId="to" onClose={() => {}} onCreate={onCreate} />,
    );

    await waitFor(() => expect(screen.getByTestId('crossfade-modal-target-list')).toBeTruthy());

    // No role filter: BOTH target tracks are offered (was filtered to the origin role).
    expect(listValues('crossfade-modal-target-list')).toEqual(['t1', 't2']);

    // Default selection is bells → chimes (a cross-role pairing).
    fireEvent.click(screen.getByTestId('crossfade-modal-confirm'));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreate).toHaveBeenCalledWith(
      { dbId: 'o1', name: 'Bells', role: 'bells' },
      { dbId: 't1', name: 'Chimes', role: 'chimes' },
    );
  });

  it('hides already-crossfaded source tracks from BOTH lists (used once)', async () => {
    const host = makeHost(
      [{ dbId: 'o1', name: 'Bells', role: 'bells' }, { dbId: 'o2', name: 'Harp', role: 'harp' }],
      [{ dbId: 't1', name: 'Chimes', role: 'chimes' }, { dbId: 't2', name: 'Pad', role: 'pads' }],
    );
    render(
      <CrossfadeModal
        host={host}
        open
        fromSceneId="from"
        toSceneId="to"
        excludeSourceDbIds={['o1', 't1']}
        onClose={() => {}}
        onCreate={jest.fn(async () => {})}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('crossfade-modal-origin-list')).toBeTruthy());
    expect(listValues('crossfade-modal-origin-list')).toEqual(['o2']); // o1 used → hidden
    expect(listValues('crossfade-modal-target-list')).toEqual(['t2']); // t1 used → hidden
  });

  it('labels origin/target with their scene names when getSceneName is available', async () => {
    const host = {
      listSceneFamilyTracks: jest.fn(async (id: string) =>
        id === 'from' ? [{ dbId: 'o1', name: 'Bells', role: 'bells' }] : [{ dbId: 't1', name: 'Chimes', role: 'chimes' }],
      ),
      getSceneName: jest.fn(async (id: string) => (id === 'from' ? 'Verse' : 'Emotion')),
      showToast: jest.fn(),
    } as unknown as PluginHost;
    render(
      <CrossfadeModal host={host} open fromSceneId="from" toSceneId="to" onClose={() => {}} onCreate={jest.fn(async () => {})} />,
    );
    await waitFor(() => expect(screen.getByTestId('crossfade-modal-origin-list')).toBeTruthy());
    const text = (screen.getByTestId('crossfade-modal-box') as HTMLElement).textContent ?? '';
    expect(text).toContain('(Verse)'); // Origin (Verse)
    expect(text).toContain('(Emotion)'); // Target (Emotion)
  });

  it('shows an empty-target message only when the target scene has no tracks', async () => {
    const host = makeHost([{ dbId: 'o1', name: 'Bells', role: 'bells' }], []);
    render(
      <CrossfadeModal host={host} open fromSceneId="from" toSceneId="to" onClose={() => {}} onCreate={jest.fn(async () => {})} />,
    );
    await waitFor(() => expect(screen.getByTestId('crossfade-modal-empty-target')).toBeTruthy());
    expect((screen.getByTestId('crossfade-modal-confirm') as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows an empty-origin message when the origin scene has no family tracks', async () => {
    const host = makeHost([], [{ dbId: 't1', name: 'Bass', role: 'bass' }]);
    render(
      <CrossfadeModal host={host} open fromSceneId="from" toSceneId="to" onClose={() => {}} onCreate={jest.fn(async () => {})} />,
    );
    await waitFor(() => expect(screen.getByTestId('crossfade-modal-empty-origin')).toBeTruthy());
  });

  it('labels each row by its prompt, with role + short id beneath, and selects on click', async () => {
    const ORIGIN_A = 'aaaaaaaa-1111-2222-3333-444444444444';
    const ORIGIN_B = 'bbbbbbbb-1111-2222-3333-444444444444';
    const host = makeHost(
      [
        { dbId: ORIGIN_A, name: 'Synth 1', role: 'pads', prompt: 'warm analog pad, slow attack' },
        { dbId: ORIGIN_B, name: 'Synth 2', role: 'bass', prompt: 'punchy reese bass' },
      ],
      [{ dbId: 't1', name: 'Chimes', role: 'chimes', prompt: 'glassy bell arp' }],
    );
    const onCreate = jest.fn(async () => {});
    render(
      <CrossfadeModal host={host} open fromSceneId="from" toSceneId="to" onClose={() => {}} onCreate={onCreate} />,
    );
    await waitFor(() => expect(screen.getByTestId(`crossfade-modal-origin-option-${ORIGIN_A}`)).toBeTruthy());

    // Prompt is the prominent label; role + an 8-char id prefix sit beneath.
    const rowA = screen.getByTestId(`crossfade-modal-origin-option-${ORIGIN_A}`);
    expect(rowA.textContent).toContain('warm analog pad, slow attack');
    expect(rowA.textContent).toContain('pads');
    expect(rowA.textContent).toContain('aaaaaaaa'); // short id prefix shown
    expect(rowA.textContent).not.toContain(ORIGIN_A); // …not the full id

    // Click the SECOND origin row, confirm → onCreate receives that track as origin.
    fireEvent.click(screen.getByTestId(`crossfade-modal-origin-option-${ORIGIN_B}`));
    fireEvent.click(screen.getByTestId('crossfade-modal-confirm'));
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ dbId: ORIGIN_B, name: 'Synth 2', role: 'bass' }),
      expect.anything(),
    );
  });

  it('falls back to the display name when a track has no prompt', async () => {
    const host = makeHost(
      [{ dbId: 'o1', name: 'Legacy Bass', role: 'bass' }], // no prompt
      [{ dbId: 't1', name: 'Pad', role: 'pads' }],
    );
    render(
      <CrossfadeModal host={host} open fromSceneId="from" toSceneId="to" onClose={() => {}} onCreate={jest.fn(async () => {})} />,
    );
    await waitFor(() => expect(screen.getByTestId('crossfade-modal-origin-option-o1')).toBeTruthy());
    expect(screen.getByTestId('crossfade-modal-origin-option-o1').textContent).toContain('Legacy Bass');
  });
});

describe('CrossfadeTrackRow', () => {
  function renderRow(over: Partial<Parameters<typeof CrossfadeTrackRow>[0]> = {}) {
    const props = {
      origin: layer({ trackId: 'o' }),
      target: layer({ trackId: 'tg' }),
      onMuteToggle: jest.fn(),
      onSoloToggle: jest.fn(),
      onVolumeChange: jest.fn(),
      onPanChange: jest.fn(),
      onDelete: jest.fn(),
      ...over,
    };
    render(<CrossfadeTrackRow {...props} />);
    return props;
  }

  it('renders two locked layers + a slider, omitting sound/generation controls', () => {
    renderRow();
    expect(screen.getByTestId('crossfade-track-row')).toBeTruthy();
    expect(screen.getByTestId('crossfade-slider')).toBeTruthy();
    // Locked: the inner rows expose no Create / Shuffle / inner-delete.
    expect(screen.queryByTestId('sdk-generate-button')).toBeNull();
    expect(screen.queryByTestId('sdk-shuffle-button')).toBeNull();
    expect(screen.queryAllByTestId('sdk-delete-button')).toHaveLength(0);
    // Exactly one composite delete for the whole pair.
    expect(screen.getByTestId('crossfade-delete-button')).toBeTruthy();
  });

  it('renders the slider read-only when onSliderChange is omitted', () => {
    renderRow();
    expect((screen.getByTestId('crossfade-slider') as HTMLInputElement).disabled).toBe(true);
  });

  it('deletes the whole pair only after confirmation', () => {
    const { onDelete } = renderRow();
    fireEvent.click(screen.getByTestId('crossfade-delete-button'));
    expect(onDelete).not.toHaveBeenCalled(); // confirm first
    fireEvent.click(screen.getByTestId('crossfade-delete-confirm-confirm'));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it('mute is group-wired — both layers share one handler', () => {
    const { onMuteToggle } = renderRow();
    const muteButtons = screen.getAllByTestId('sdk-mute-button');
    expect(muteButtons).toHaveLength(2); // one per layer
    fireEvent.click(muteButtons[0]);
    expect(onMuteToggle).toHaveBeenCalledTimes(1);
  });
});

describe('parseCrossfadePairs (shared SDK metadata)', () => {
  it('assembles a complete pair from two member scene-data entries (ignoring other keys)', () => {
    const sceneData = {
      'track:topDb:crossfade': { groupId: 'g1', slot: 'origin', partnerDbId: 'botDb', sourceTrackDbId: 'srcO', sourceSceneId: 'from', sourceName: 'Sub Bass', soundLabel: 'PresetA', sliderPos: 0.5 },
      'track:botDb:crossfade': { groupId: 'g1', slot: 'target', partnerDbId: 'topDb', sourceTrackDbId: 'srcT', sourceSceneId: 'to', sourceName: 'Funky Bass', soundLabel: 'PresetB', sliderPos: 0.5 },
      'track:topDb:prompt': 'ignored',
      'panelTrackOrder': ['topDb', 'botDb'],
    };
    const pairs = parseCrossfadePairs(sceneData);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({
      groupId: 'g1',
      originDbId: 'topDb',
      targetDbId: 'botDb',
      originSourceDbId: 'srcO',
      targetSourceDbId: 'srcT',
      originSourceName: 'Sub Bass',
      targetSourceName: 'Funky Bass',
      targetSoundLabel: 'PresetB',
    });
  });

  it('omits a half-broken group (only one member present)', () => {
    const sceneData = {
      'track:topDb:crossfade': { groupId: 'g1', slot: 'origin', partnerDbId: 'botDb', sourceName: 'X' },
    };
    expect(parseCrossfadePairs(sceneData)).toEqual([]);
  });

  it('ignores malformed crossfade values', () => {
    const sceneData = {
      'track:a:crossfade': { slot: 'origin' }, // no groupId
      'track:b:crossfade': null,
      'track:c:crossfade': 'nope',
    };
    expect(parseCrossfadePairs(sceneData)).toEqual([]);
  });

  it('exposes the equal-power center gain (~-3 dB)', () => {
    expect(EQUAL_POWER_GAIN).toBeCloseTo(0.707, 3);
  });
});

describe('buildCrossfadeInpaintPrompt (inpainting context for Gemini)', () => {
  const origin = [{ pitch: 31, startBeat: 0, durationBeats: 2, velocity: 100 }];
  const target = [{ pitch: 36, startBeat: 0, durationBeats: 0.5, velocity: 110 }];

  it('frames a melodic morph with source keys, pitch-named gloss, and exact JSON', () => {
    const p = buildCrossfadeInpaintPrompt({
      role: 'bass', bars: 4, originName: 'Sub Bass', targetName: 'Funky Bass',
      originKey: 'G minor', targetKey: 'C minor', originNotes: origin, targetNotes: target,
    });
    expect(p).toContain('inpainting');
    expect(p).toContain('modulates from G minor toward C minor');
    expect(p).toContain('"Sub Bass" in G minor');
    expect(p).toContain('G1@0'); // pitch-named gloss (MIDI 31 = G1)
    expect(p).toContain('"pitch":31'); // exact JSON retained for symmetry/precision
    expect(p).not.toContain('Concurrent tracks'); // no sibling layers (dropped on purpose)
    expect(p).not.toContain('Key:'); // harmonic frame is auto-prefixed, not restated here
  });

  it('uses a rhythm gloss (no pitch names) for percussive patterns', () => {
    const p = buildCrossfadeInpaintPrompt({
      role: 'kick', bars: 4, originName: 'Kick A', targetName: 'Kick B',
      originKey: null, targetKey: null, originNotes: origin, targetNotes: target, percussive: true,
    });
    expect(p).toContain('0(v100)'); // rhythm gloss = onset(velocity)
    expect(p).not.toMatch(/[A-G]#?\d@/); // no pitch-name@beat tokens
    expect(p).toContain('resolves toward the destination key'); // no keys → generic modulation
  });

  it('degrades gracefully when an endpoint is empty', () => {
    const p = buildCrossfadeInpaintPrompt({
      role: 'bass', bars: 4, originName: 'A', targetName: 'B', originNotes: [], targetNotes: target,
    });
    expect(p).toContain('ORIGIN is empty');
  });
});

describe('buildCrossfadeVolumeCurves (Phase 3 functional fader)', () => {
  it('produces equal-power origin/target curves with the crossover at sliderPos', () => {
    const { origin, target } = buildCrossfadeVolumeCurves(4, 120, 0.5, 16);
    expect(origin).toHaveLength(17); // steps + 1
    expect(target).toHaveLength(17);
    // Time spans the clip window [0, (4*4*60)/120 = 8s].
    expect(origin[0].time).toBe(0);
    expect(origin[origin.length - 1].time).toBeCloseTo(8, 2);
    // Origin fades OUT (loud → silent); target is the mirror (silent → loud).
    expect(origin[0].db).toBeCloseTo(0, 1);
    expect(origin[origin.length - 1].db).toBeLessThan(-30);
    expect(target[0].db).toBeLessThan(-30);
    expect(target[target.length - 1].db).toBeCloseTo(0, 1);
    // At the crossover (sliderPos 0.5 → middle), both ≈ -3 dB (equal power).
    const mid = origin.length >> 1;
    expect(origin[mid].db).toBeCloseTo(-3, 0);
    expect(target[mid].db).toBeCloseTo(-3, 0);
  });

  it('moves the crossover earlier/later with sliderPos', () => {
    const early = buildCrossfadeVolumeCurves(4, 120, 0.2, 20);
    const late = buildCrossfadeVolumeCurves(4, 120, 0.8, 20);
    // At the same early point in time, an early crossover has the target already louder.
    expect(early.target[4].db).toBeGreaterThan(late.target[4].db);
  });
});
