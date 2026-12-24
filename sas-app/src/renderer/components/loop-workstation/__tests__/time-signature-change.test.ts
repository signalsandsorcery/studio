/**
 * runTimeSignatureChange — the Contract panel Meter-select flow (Migration
 * 078, P7). This is the REAL handler body LoopWorkstation binds (not a
 * mirrored predicate): the suite drives it against a mocked
 * window.electronAPI and asserts the IPC dispatches, the ordering
 * (persist-first, regen-after), the chord-clear state handling, and the
 * stored-prompt regeneration contract (barsAuthority + meterAuthority
 * 'caller' + timeSignature passthrough + effectiveTimeSignature trust).
 */

import {
  runTimeSignatureChange,
  type TimeSignatureChangeDeps,
} from '../time-signature-change';

type MockToast = {
  success: jest.Mock;
  error: jest.Mock;
  warning: jest.Mock;
  info: jest.Mock;
};

interface MockApi {
  scene: { setTimeSignature: jest.Mock };
  contractPrompt: { generate: jest.Mock };
}

function installToast(): MockToast {
  const toast: MockToast = {
    success: jest.fn(),
    error: jest.fn(),
    warning: jest.fn(),
    info: jest.fn(),
  };
  (window as unknown as { toast?: MockToast }).toast = toast;
  return toast;
}

function installApi(overrides?: Partial<MockApi>): MockApi {
  const api: MockApi = {
    scene: {
      setTimeSignature: jest.fn().mockResolvedValue({
        success: true,
        timeSignature: '3/4',
        chordProgressionCleared: true,
      }),
    },
    contractPrompt: {
      generate: jest.fn().mockResolvedValue({
        success: true,
        parameters: { bpm: 120, key: { tonic: 'C', mode: 'minor' }, style: 'pop', genre: null },
        chords: Array(24).fill('C:min'), // 8 bars × 3 slots (3/4)
        effectiveBars: 8,
        effectiveTimeSignature: '3/4',
      }),
    },
    ...overrides,
  };
  (window as unknown as { electronAPI?: MockApi }).electronAPI = api;
  return api;
}

function makeDeps(overrides?: Partial<TimeSignatureChangeDeps>): TimeSignatureChangeDeps & {
  service: { updateSceneTimeSignature: jest.Mock; updateChordProgression: jest.Mock };
  applyMeterToState: jest.Mock;
  applyContractToState: jest.Mock;
  setGenerating: jest.Mock;
} {
  const deps = {
    scene: { id: 'scene-1', bars: 8, timeSignature: '4/4', contractPrompt: null },
    locked: false,
    current: () => true,
    service: {
      updateSceneTimeSignature: jest.fn(),
      updateChordProgression: jest.fn().mockResolvedValue(undefined),
    },
    applyMeterToState: jest.fn(),
    applyContractToState: jest.fn(),
    setGenerating: jest.fn(),
    isAuthRelatedError: jest.fn().mockReturnValue(false),
    ...overrides,
  };
  return deps as ReturnType<typeof makeDeps>;
}

afterEach(() => {
  delete (window as unknown as { toast?: MockToast }).toast;
  delete (window as unknown as { electronAPI?: MockApi }).electronAPI;
  jest.clearAllMocks();
});

describe('runTimeSignatureChange — gates', () => {
  it('warns "Choose a scene first" and dispatches no IPC when there is no active scene', async () => {
    const toast = installToast();
    const api = installApi();
    await runTimeSignatureChange('3/4', makeDeps({ scene: null }));

    expect(toast.warning).toHaveBeenCalledWith('Choose a scene first');
    expect(api.scene.setTimeSignature).not.toHaveBeenCalled();
  });

  it('raises the Meter Locked toast and dispatches no IPC when locked', async () => {
    const toast = installToast();
    const api = installApi();
    await runTimeSignatureChange('3/4', makeDeps({ locked: true }));

    expect(toast.warning).toHaveBeenCalledWith(
      'Meter Locked',
      'Delete all tracks in this scene to change the meter'
    );
    expect(api.scene.setTimeSignature).not.toHaveBeenCalled();
  });

  it('no-ops (no IPC, no toast) when the picked meter equals the current one', async () => {
    const toast = installToast();
    const api = installApi();
    await runTimeSignatureChange('4/4', makeDeps());

    expect(api.scene.setTimeSignature).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe('runTimeSignatureChange — persist path (no stored prompt)', () => {
  it('dispatches scene:setTimeSignature and mirrors the result into service + state', async () => {
    const toast = installToast();
    const api = installApi();
    const deps = makeDeps();
    await runTimeSignatureChange('3/4', deps);

    expect(api.scene.setTimeSignature).toHaveBeenCalledWith('scene-1', '3/4');
    expect(deps.service.updateSceneTimeSignature).toHaveBeenCalledWith('scene-1', '3/4', {
      chordProgressionCleared: true,
    });
    expect(deps.applyMeterToState).toHaveBeenCalledWith('scene-1', '3/4', true);
    // The toast tells the user the chords were cleared for the new meter.
    expect(toast.success).toHaveBeenCalledWith(
      'Meter Updated',
      expect.stringContaining('chords cleared')
    );
    // No stored prompt → no regen.
    expect(api.contractPrompt.generate).not.toHaveBeenCalled();
    expect(deps.setGenerating).not.toHaveBeenCalled();
  });

  it('does not claim chords were cleared when the service reports no clear', async () => {
    const toast = installToast();
    installApi({
      scene: {
        setTimeSignature: jest.fn().mockResolvedValue({
          success: true,
          timeSignature: '3/4',
          chordProgressionCleared: false,
        }),
      },
    });
    const deps = makeDeps();
    await runTimeSignatureChange('3/4', deps);

    expect(deps.applyMeterToState).toHaveBeenCalledWith('scene-1', '3/4', false);
    expect(toast.success).toHaveBeenCalledWith('Meter Updated', 'Scene set to 3/4');
  });

  it('surfaces a failed persist as an error toast and applies nothing', async () => {
    const toast = installToast();
    installApi({
      scene: {
        setTimeSignature: jest.fn().mockResolvedValue({ success: false, error: 'locked (has_tracks)' }),
      },
    });
    const deps = makeDeps();
    await runTimeSignatureChange('3/4', deps);

    expect(toast.error).toHaveBeenCalledWith('Set Meter Failed', 'locked (has_tracks)');
    expect(deps.service.updateSceneTimeSignature).not.toHaveBeenCalled();
    expect(deps.applyMeterToState).not.toHaveBeenCalled();
  });
});

describe('runTimeSignatureChange — stored-prompt regeneration', () => {
  const storedScene = {
    id: 'scene-1',
    bars: 8,
    timeSignature: '4/4',
    contractPrompt: 'dark waltz',
  };

  it('persists FIRST, then regenerates with caller authorities and the new meter', async () => {
    installToast();
    const api = installApi();
    const deps = makeDeps({ scene: storedScene });
    await runTimeSignatureChange('3/4', deps);

    // Ordering: the meter persist precedes the regen (setTimeSignature clears
    // the progression row; regen chords are written after).
    expect(api.scene.setTimeSignature.mock.invocationCallOrder[0]).toBeLessThan(
      api.contractPrompt.generate.mock.invocationCallOrder[0]
    );
    expect(api.contractPrompt.generate).toHaveBeenCalledWith({
      prompt: 'dark waltz (8 bars)',
      bars: 8,
      sceneId: 'scene-1',
      barsAuthority: 'caller',
      meterAuthority: 'caller',
      timeSignature: '3/4',
    });
    // Fresh chords land in the service + state with the effective meter.
    expect(deps.service.updateChordProgression).toHaveBeenCalledWith(
      Array(24).fill('C:min'),
      { tonic: 'C', mode: 'minor' },
      'scene-1'
    );
    expect(deps.applyContractToState).toHaveBeenCalledWith(
      'scene-1',
      '3/4',
      { tonic: 'C', mode: 'minor' },
      Array(24).fill('C:min')
    );
    // Busy state toggled around the regen.
    expect(deps.setGenerating).toHaveBeenNthCalledWith(1, 'scene-1', true);
    expect(deps.setGenerating).toHaveBeenNthCalledWith(2, 'scene-1', false);
  });

  it('trusts the returned effectiveTimeSignature (P6-deferred renderer apply)', async () => {
    installToast();
    installApi({
      contractPrompt: {
        generate: jest.fn().mockResolvedValue({
          success: true,
          parameters: { bpm: 120, key: { tonic: 'D', mode: 'minor' }, style: 'pop', genre: null },
          chords: Array(48).fill('D:min'), // 8 bars × 6 slots (6/8)
          effectiveBars: 8,
          effectiveTimeSignature: '6/8',
        }),
      },
    });
    const deps = makeDeps({ scene: storedScene });
    await runTimeSignatureChange('3/4', deps);

    // The renderer applies what the IPC reports, not what it asked for —
    // service model re-synced and state stamped with 6/8.
    expect(deps.service.updateSceneTimeSignature).toHaveBeenLastCalledWith('scene-1', '6/8');
    expect(deps.applyContractToState).toHaveBeenCalledWith(
      'scene-1',
      '6/8',
      { tonic: 'D', mode: 'minor' },
      Array(48).fill('D:min')
    );
  });

  it('refuses a mis-sized grid (bars × slotsPerBar guard) and leaves chords cleared', async () => {
    const toast = installToast();
    installApi({
      contractPrompt: {
        generate: jest.fn().mockResolvedValue({
          success: true,
          parameters: { bpm: 120, key: { tonic: 'C', mode: 'minor' }, style: 'pop', genre: null },
          chords: Array(32).fill('C:min'), // 8 bars × 4 — WRONG for 3/4 (expect 24)
          effectiveBars: 8,
          effectiveTimeSignature: '3/4',
        }),
      },
    });
    const deps = makeDeps({ scene: storedScene });
    await runTimeSignatureChange('3/4', deps);

    expect(deps.service.updateChordProgression).not.toHaveBeenCalled();
    expect(deps.applyContractToState).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      'Chord Regen Failed',
      expect.stringContaining('did not fit 8 bars of 3/4')
    );
    // Meter itself stays applied (persist already succeeded).
    expect(deps.applyMeterToState).toHaveBeenCalledWith('scene-1', '3/4', true);
    expect(deps.setGenerating).toHaveBeenLastCalledWith('scene-1', false);
  });

  it('keeps the new meter with cleared chords when the regen fails', async () => {
    const toast = installToast();
    installApi({
      contractPrompt: {
        generate: jest.fn().mockResolvedValue({ success: false, error: 'llm down' }),
      },
    });
    const deps = makeDeps({ scene: storedScene });
    await runTimeSignatureChange('3/4', deps);

    expect(deps.applyMeterToState).toHaveBeenCalledWith('scene-1', '3/4', true);
    expect(deps.applyContractToState).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('Chord Regen Failed', 'llm down');
    expect(deps.setGenerating).toHaveBeenLastCalledWith('scene-1', false);
  });
});

describe('meter edit ownership', () => {
  it.each(['persist', 'generate', 'chords', 'reject'])('ignores invalidation during %s', async step => {
    const toast = installToast();
    const api = installApi();
    let current = true;
    const deps = makeDeps({
      current: () => current,
      scene: { id: 'scene-1', bars: 8, contractPrompt: 'sway' },
    });
    const delayed = step === 'generate' ? api.contractPrompt.generate
      : step === 'chords' ? deps.service.updateChordProgression : api.scene.setTimeSignature;
    const valid = delayed.getMockImplementation()!;
    delayed.mockImplementationOnce(async () => {
      current = false;
      if (step === 'reject') throw new Error('obsolete');
      return valid();
    });
    await runTimeSignatureChange('3/4', deps);
    if (step === 'persist' || step === 'reject') {
      expect(deps.service.updateSceneTimeSignature).not.toHaveBeenCalled();
      expect(deps.applyMeterToState).not.toHaveBeenCalled();
      expect(api.contractPrompt.generate).not.toHaveBeenCalled();
    }
    expect(deps.service.updateChordProgression).toHaveBeenCalledTimes(step === 'chords' ? 1 : 0);
    expect(deps.applyContractToState).not.toHaveBeenCalled();
    expect(deps.setGenerating).not.toHaveBeenCalledWith('scene-1', false);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });
});
