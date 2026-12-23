/**
 * The engine's simulated input (tests without a sound card): asked for only together with the virtual device, and only
 * with a delay the engine takes.
 */
import { CORE_PROFILE, simulatedInputFromEnv, type LaunchSettings } from '../engine-profile';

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
  });
});
