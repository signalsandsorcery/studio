import { describe, it, expect } from '@jest/globals';
import {
  ACTION_NEEDS,
  degradedFor,
  needNotReady,
  notReadyFor,
  PANEL_NEEDS,
  refusalFor,
  silentTracksNotice, systemsNotReady,
  type Need,
  type ReadinessAction,
  type ReadinessInput,
} from '../system-readiness';

const ready: ReadinessInput = {
  synthLoadable: true,
  synthPending: false,
  presets: { status: 'installed' },
  audioTool: { status: 'installed' },
  engine: { status: 'running' },
};

describe('one readiness rule for the status pill and every guarded action', () => {
  it('is ready only when the engine runs, the synth loads, and presets and audio tools are installed', () => {
    expect(systemsNotReady(ready)).toBeNull();
  });

  it('missing synth presets are named, with the cause, and waiting will not help', () => {
    expect(systemsNotReady({ ...ready, presets: { status: 'not_installed', error: 'PRESET_VERSION was not found.' } }))
      .toEqual({ reason: 'The synth presets are not installed. PRESET_VERSION was not found.', waiting: false });
    expect(systemsNotReady({ ...ready, presets: { status: 'not_installed' } }))
      .toEqual({ reason: 'The synth presets are not installed.', waiting: false });
    expect(systemsNotReady({ ...ready, presets: { status: 'error', error: 'EACCES' } }))
      .toEqual({ reason: 'The synth presets could not be checked. EACCES', waiting: false });
  });

  it('an engine that stopped or failed gives its own words', () => {
    expect(systemsNotReady({ ...ready, engine: { status: 'error', error: 'This browser has no Web Audio, so Web Studio cannot play.' } }))
      .toEqual({ reason: 'This browser has no Web Audio, so Web Studio cannot play.', waiting: false });
    expect(systemsNotReady({ ...ready, engine: { status: 'stopped' } }))
      .toEqual({ reason: 'The audio engine is stopped.', waiting: false });
    expect(systemsNotReady({ ...ready, engine: { status: 'error', error: '  ' } }))
      .toEqual({ reason: 'The audio engine reported an error.', waiting: false });
  });

  it('anything still starting or being checked says so and is marked as waiting', () => {
    expect(systemsNotReady({ ...ready, engine: { status: 'starting' } })).toEqual({ reason: 'The audio engine is still starting.', waiting: true });
    expect(systemsNotReady({ ...ready, engine: { status: 'checking' } })).toEqual({ reason: 'The audio engine is still starting.', waiting: true });
    expect(systemsNotReady({ ...ready, synthLoadable: false, synthPending: true })).toEqual({ reason: 'The synth is still being set up.', waiting: true });
    expect(systemsNotReady({ ...ready, presets: { status: 'checking' } })).toEqual({ reason: 'The synth presets are still being checked.', waiting: true });
    expect(systemsNotReady({ ...ready, audioTool: { status: 'checking' } })).toEqual({ reason: 'The audio tools are still being checked.', waiting: true });
  });

  it('a synth that cannot load and missing audio tools are each named', () => {
    expect(systemsNotReady({ ...ready, synthLoadable: false })).toEqual({ reason: 'The synth could not be loaded.', waiting: false });
    expect(systemsNotReady({ ...ready, audioTool: { status: 'not_installed' } })).toEqual({ reason: 'The audio tools are not installed.', waiting: false });
  });

  it('a cause that only repeats the sentence is left out; one that adds something is kept', () => {
    // Seen on Electron: "The audio tools are not installed. Audio tool not installed".
    expect(systemsNotReady({ ...ready, audioTool: { status: 'not_installed', error: 'Audio tool not installed' } }))
      .toEqual({ reason: 'The audio tools are not installed.', waiting: false });
    expect(systemsNotReady({ ...ready, audioTool: { status: 'not_installed', error: 'Expected it in resources/audio-tool/arm64.' } }))
      .toEqual({ reason: 'The audio tools are not installed. Expected it in resources/audio-tool/arm64.', waiting: false });
  });

  it('the first unmet need wins: engine, then synth, then presets, then audio tools', () => {
    const all: ReadinessInput = {
      synthLoadable: false,
      synthPending: false,
      presets: { status: 'not_installed' },
      audioTool: { status: 'not_installed' },
      engine: { status: 'stopped' },
    };
    expect(systemsNotReady(all)?.reason).toBe('The audio engine is stopped.');
    expect(systemsNotReady({ ...all, engine: { status: 'running' } })?.reason).toBe('The synth could not be loaded.');
    expect(systemsNotReady({ ...all, engine: { status: 'running' }, synthLoadable: true })?.reason).toBe('The synth presets are not installed.');
    expect(systemsNotReady({ ...all, engine: { status: 'running' }, synthLoadable: true, presets: { status: 'installed' } })?.reason)
      .toBe('The audio tools are not installed.');
  });
});

describe('each action asks only for what it needs', () => {
  const actions = Object.keys(ACTION_NEEDS) as ReadinessAction[];
  const sceneEdits: ReadinessAction[] = ['scene.add', 'scene.delete', 'scene.duplicate', 'scene.switch', 'scene.rename',
    'scene.setLength', 'scene.setChordsOrKey'];
  /** A host with the engine and nothing else: no synth, no presets, no audio tools. */
  const engineOnly: ReadinessInput = {
    synthLoadable: false,
    synthPending: false,
    presets: { status: 'not_installed' },
    audioTool: { status: 'not_installed' },
    engine: { status: 'running' },
  };

  it('a host without the synth, its presets or the audio tools still edits scenes', () => {
    expect(systemsNotReady(engineOnly)?.reason).toBe('The synth could not be loaded.');
    for (const action of sceneEdits) expect(notReadyFor(action, engineOnly)).toBeNull();
    expect(notReadyFor('transition.createScene', engineOnly)).toBeNull();
    expect(notReadyFor('project.saveOrSaveAs', engineOnly)).toBeNull();
    expect(notReadyFor('history.undoRedo', engineOnly)).toBeNull();
    for (const action of sceneEdits) expect(degradedFor(action, engineOnly)).toEqual([]);
  });

  it('Play runs without the synth and names what is missing; a preset audition is refused', () => {
    expect(notReadyFor('transport.play', engineOnly)).toBeNull();
    expect(degradedFor('transport.play', engineOnly)).toEqual(['synth']);
    expect(degradedFor('transport.play', { ...engineOnly, synthLoadable: true })).toEqual([]);
    expect(degradedFor('transport.play', ready)).toEqual([]);
    expect(silentTracksNotice(2, engineOnly)).toEqual(['2 synth tracks are silent', 'The synth could not be loaded.']);
    expect(silentTracksNotice(1, engineOnly)?.[0]).toBe('1 synth track is silent');
    expect(silentTracksNotice(0, engineOnly)).toBeNull();
    expect(silentTracksNotice(2, { ...engineOnly, synthLoadable: true })).toBeNull();
    expect(needNotReady('synth', engineOnly)).toEqual({ reason: 'The synth could not be loaded.', waiting: false });
    expect(notReadyFor('preset.audition', engineOnly)).toEqual({ reason: 'The synth could not be loaded.', waiting: false });
  });

  it('with the built-in synth and no Surge XT a track is added, and a saved song still says which tracks are silent', () => {
    const builtIn: ReadinessInput = { ...ready, synthLoadable: true, surgeLoadable: false };
    expect(systemsNotReady(builtIn)).toBeNull();
    expect(notReadyFor('track.addWithSynth', builtIn)).toBeNull();
    expect(silentTracksNotice(2, builtIn)).toEqual(['2 synth tracks are silent', 'The synth could not be loaded.']);
    expect(silentTracksNotice(0, builtIn)).toBeNull();
    expect(silentTracksNotice(2, { ...builtIn, surgeLoadable: true })).toBeNull();
  });

  it('nothing runs without the engine: the project document lives with it', () => {
    const starting: ReadinessInput = { ...ready, engine: { status: 'starting' } };
    for (const action of actions) {
      expect(notReadyFor(action, starting)).toEqual({ reason: 'The audio engine is still starting.', waiting: true });
    }
    const stopped: ReadinessInput = { ...engineOnly, engine: { status: 'stopped' } };
    expect(notReadyFor('scene.duplicate', stopped)).toEqual({ reason: 'The audio engine is stopped.', waiting: false });
    expect(notReadyFor('transport.play', stopped)).toEqual({ reason: 'The audio engine is stopped.', waiting: false });
  });

  it('missing audio tools refuse an audio import and nothing else', () => {
    const noTools: ReadinessInput = { ...ready, audioTool: { status: 'not_installed' } };
    for (const action of actions) {
      expect(notReadyFor(action, noTools)).toEqual(
        action === 'audio.import' ? { reason: 'The audio tools are not installed.', waiting: false } : null);
      expect(degradedFor(action, noTools)).toEqual([]);
    }
  });

  it('a recording needs the engine and nothing else', () => {
    expect(notReadyFor('audio.record', engineOnly)).toBeNull();
    expect(degradedFor('audio.record', engineOnly)).toEqual([]);
    expect(notReadyFor('audio.record', { ...ready, engine: { status: 'stopped' } })?.reason).toBe('The audio engine is stopped.');
  });

  it('without the synth, its presets and the audio tools, the panels that do not use them still work', () => {
    const open = (input: ReadinessInput) => Object.keys(PANEL_NEEDS)
      .filter((id) => notReadyFor(PANEL_NEEDS[id], input) === null).map((id) => id.split('/')[1]);
    expect(open(engineOnly)).toEqual(['drum-generator', 'instrument-generator', 'recorder']);
    expect(open({ ...engineOnly, audioTool: { status: 'installed' } }))
      .toEqual(['drum-generator', 'instrument-generator', 'loops', 'prompt2audio', 'stems', 'text2voice-generator', 'recorder']);
    expect(open({ ...ready, audioTool: { status: 'not_installed' } })).toEqual(['drum-generator', 'instrument-generator',
      'synth-generator', 'bass-generator', 'ensemble-generator', 'arp-generator', 'pad-generator', 'recorder']);
    expect(open({ ...ready, engine: { status: 'stopped' } })).toEqual([]);
  });

  it('an export or a render never runs degraded: missing presets refuse it', () => {
    const noPresets: ReadinessInput = { ...ready, presets: { status: 'not_installed', error: 'PRESET_VERSION was not found.' } };
    for (const action of ['export.audioOrPlayable', 'render.freezeOrBounce'] as const) {
      expect(degradedFor(action, engineOnly)).toEqual([]);
      expect(notReadyFor(action, noPresets))
        .toEqual({ reason: 'The synth presets are not installed. PRESET_VERSION was not found.', waiting: false });
    }
    expect(notReadyFor('scene.add', noPresets)).toBeNull();
  });

  it('the status pill is unchanged: it is ready exactly when every action runs with nothing missing', () => {
    const engines: ReadinessInput['engine'][] = [{ status: 'running' }, { status: 'starting' }, { status: 'stopped' }, { status: 'error' }];
    const installs: ReadinessInput['presets'][] = [{ status: 'installed' }, { status: 'checking' }, { status: 'not_installed' }, { status: 'error' }];
    const order: Need[] = ['engine', 'synth', 'presets', 'audioTools'];
    let checked = 0;
    const synths = [
      { synthLoadable: true, synthPending: false },
      { synthLoadable: false, synthPending: true },
      { synthLoadable: false, synthPending: false },
    ];
    for (const engine of engines) for (const presets of installs) for (const audioTool of installs) {
      for (const synth of synths) {
        const input: ReadinessInput = { engine, presets, audioTool, ...synth };
        const pill = systemsNotReady(input);
        const firstUnmet = order.map(need => needNotReady(need, input)).find(unmet => unmet !== null) ?? null;
        expect(pill).toEqual(firstUnmet);
        const everythingRuns = actions.every(action => notReadyFor(action, input) === null && degradedFor(action, input).length === 0);
        expect(pill === null).toBe(everythingRuns);
        checked += 1;
      }
    }
    expect(checked).toBe(192);
  });

  it('a guard refuses by the action when it has the input, and by the one rule when it has not', () => {
    const notReady = systemsNotReady(engineOnly);
    expect(refusalFor('scene.duplicate', { readiness: engineOnly, isAllSystemsConnected: false, notReady })).toBeNull();
    expect(refusalFor('audio.import', { readiness: engineOnly, isAllSystemsConnected: false, notReady }))
      .toBe('The audio tools are not installed.');
    expect(refusalFor('scene.duplicate', { isAllSystemsConnected: false, notReady })).toBe('The synth could not be loaded.');
    expect(refusalFor('scene.duplicate', { isAllSystemsConnected: false }))
      .toBe('Not all systems are connected yet. Try again in a moment.');
    expect(refusalFor('scene.duplicate', { isAllSystemsConnected: true })).toBeNull();
  });
});
