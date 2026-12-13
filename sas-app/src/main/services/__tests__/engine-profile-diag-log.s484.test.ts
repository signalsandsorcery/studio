/**
 * @jest-environment node
 */
/**
 * S-484 (D-418): the diagnostic log's launch flags and env reach a production engine core only; a lab core gets the env
 * but never the folder flags. (S-880 P10b: the C++ engine's unchanged-launch case went with its profile.)
 */
import { CORE_PROFILE, type LaunchSettings } from '../engine-profile';

const base: LaunchSettings = { bufferSize: 512, dummyDevice: false, crashLogDir: '/L', coreBuild: 'production' };
const diag: Partial<LaunchSettings> = {
  diagLogDir: '/L/Signals & Sorcery/core',
  hostLogDir: '/L/Signals & Sorcery/host',
  diagEnv: { SAS_LOG: 'info', SAS_LOG_SALT: '000102030405060708090a0b0c0d0e0f' },
};

describe('S-484 launch flags', () => {
  it('production core: --log-dir and --host-log-dir after the existing flags; SAS_LOG + SAS_LOG_SALT set', () => {
    expect(CORE_PROFILE.args(9998, { ...base, ...diag })).toEqual([
      '--port', '9998', '--buffer-size', '512', '--crash-log', '/L',
      '--log-dir', '/L/Signals & Sorcery/core', '--host-log-dir', '/L/Signals & Sorcery/host',
    ]);
    const env = CORE_PROFILE.env({ PATH: '/bin', SAS_LOG: 'trace', SAS_LOG_SALT: 'stale' }, { ...base, ...diag });
    expect(env).toEqual({ PATH: '/bin', SAS_EXIT_WITH_PARENT: '1', SAS_LOG: 'info', SAS_LOG_SALT: '000102030405060708090a0b0c0d0e0f' });
  });

  it('Off: no SAS_LOG, an inherited one is dropped', () => {
    const env = CORE_PROFILE.env({ SAS_LOG: 'trace' }, { ...base, diagEnv: { SAS_LOG_SALT: 'ab'.repeat(16) } });
    expect(env.SAS_LOG).toBeUndefined();
    expect(env.SAS_LOG_SALT).toBe('ab'.repeat(16));
  });

  it('without diagnostic settings the core launch is as before', () => {
    expect(CORE_PROFILE.args(9998, base)).toEqual(['--port', '9998', '--buffer-size', '512', '--crash-log', '/L']);
    expect(CORE_PROFILE.env({ PATH: '/bin' }, base)).toEqual({ PATH: '/bin', SAS_EXIT_WITH_PARENT: '1' });
  });

  it('a lab core never gets the folder flags (its folder must sit in its isolated home)', () => {
    const args = CORE_PROFILE.args(9998, { ...base, ...diag, coreBuild: 'lab', crashLogDir: null });
    expect(args).not.toContain('--log-dir');
    expect(args).not.toContain('--host-log-dir');
  });
});
