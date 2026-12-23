/**
 * The engine's simulated input (tests without a sound card): asked for only together with the virtual device, and only
 * with a delay the engine takes.
 */
import { CORE_PROFILE, simulatedInputFromEnv, simulatedInputOptionsFromEnv, type LaunchSettings } from '../engine-profile';

const base: LaunchSettings = { bufferSize: null, dummyDevice: true, crashLogDir: null, coreBuild: 'lab' };

describe('the simulated input', () => {
  it('reads a whole number of frames, and only with the virtual device', () => {
    expect(simulatedInputFromEnv('0', true)).toBe(0);
    expect(simulatedInputFromEnv('96000', true)).toBe(96_000);
    for (const raw of [undefined, '', '-1', '1.5', '96001', '1e3', 'on', ' 5']) {
      expect(simulatedInputFromEnv(raw, true)).toBeNull();
    }
    expect(simulatedInputFromEnv('480', false)).toBeNull();
  });

  it('is one flag beside the virtual device, never beside a real one', () => {
    const args = (s: Partial<LaunchSettings>): string[] => CORE_PROFILE.args(12_345, { ...base, ...s });
    expect(args({ simulatedInput: 480 })).toEqual(['--port', '12345', '--use-dummy-device', '--simulated-input=480']);
    expect(args({ simulatedInput: 0 })).toContain('--simulated-input=0');
    expect(args({})).toEqual(['--port', '12345', '--use-dummy-device']);
    expect(args({ dummyDevice: false, simulatedInput: 480 }).join(' ')).not.toContain('simulated');
    const more = { simulatedInputLostAfter: 2.5, simulatedInputRate: 44_100 };
    expect(args({ simulatedInput: 0, ...more }).slice(3)).toEqual(['--simulated-input=0', '--simulated-input-lost-after=2.5', '--simulated-input-rate=44100']);
    expect(args(more).join(' ')).not.toContain('simulated');
    expect(args({ dummyDevice: false, simulatedInput: 0, ...more }).join(' ')).not.toContain('simulated');
  });

  it('can go away after a while, and have its own rate, within what the engine takes', () => {
    const read = (lost: string, rate: string, input: number | null = 0) =>
      Object.values(simulatedInputOptionsFromEnv({ SAS_ENGINE_SIMULATED_INPUT_LOST_AFTER: lost, SAS_ENGINE_SIMULATED_INPUT_RATE: rate }, input));
    expect(read('2.5', '44100')).toEqual([2.5, 44_100]);
    expect(read('0.1', '8000')).toEqual([0.1, 8000]);
    expect(read('3600', '192000')).toEqual([3600, 192_000]);
    for (const [lost, rate] of [['0', '7999'], ['3601', '192001'], ['-1', '44100.5'], ['', ''], ['1e2', '4e4']]) expect(read(lost, rate)).toEqual([null, null]);
    expect(read('2.5', '44100', null)).toEqual([null, null]);
  });
});
