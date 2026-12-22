import { describe, it, expect } from '@jest/globals';
import { systemsNotReady, type ReadinessInput } from '../system-readiness';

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
