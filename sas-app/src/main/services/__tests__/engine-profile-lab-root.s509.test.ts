/**
 * S-509 (L5 S8, the proof harness): a lab core's `--lab-root`. The harness runs the app with a lab `sas-core` whose
 * HOME is a scratch dir outside `~/sas-lab`, so the core must be told that dir is its lab root. Only a lab build of an
 * unpackaged app passes the flag; a production core never gets it (clap would exit 2).
 */
import * as path from 'path';
import { describe, expect, it } from '@jest/globals';
import { CORE_LAB_ROOT_ENV, CORE_PROFILE, coreLabRootFromEnv, type LaunchSettings } from '../engine-profile';

const base: LaunchSettings = { bufferSize: null, dummyDevice: true, crashLogDir: null, coreBuild: 'lab' };

describe('coreLabRootFromEnv', () => {
  it('names SAS_CORE_LAB_ROOT', () => {
    expect(CORE_LAB_ROOT_ENV).toBe('SAS_CORE_LAB_ROOT');
  });

  it('is null and silent when unset or blank', () => {
    expect(coreLabRootFromEnv(undefined, 'lab', false)).toEqual({ labRoot: null, ignored: null });
    expect(coreLabRootFromEnv('  ', 'lab', false)).toEqual({ labRoot: null, ignored: null });
  });

  it('passes an absolute path for a lab build of an unpackaged app (normalised)', () => {
    expect(coreLabRootFromEnv('/scratch/s8/run/', 'lab', false)).toEqual({ labRoot: path.normalize('/scratch/s8/run/'), ignored: null });
    expect(coreLabRootFromEnv('/scratch/s8/x/../run', 'lab', false)).toEqual({ labRoot: path.normalize('/scratch/s8/run'), ignored: null });
  });

  it('is ignored, with the reason, for a packaged app, a production build or a relative path', () => {
    expect(coreLabRootFromEnv('/scratch/run', 'lab', true)).toEqual({ labRoot: null, ignored: expect.stringContaining('packaged') });
    expect(coreLabRootFromEnv('/scratch/run', 'production', false)).toEqual({ labRoot: null, ignored: expect.stringContaining('lab core only') });
    expect(coreLabRootFromEnv('scratch/run', 'lab', false)).toEqual({ labRoot: null, ignored: expect.stringContaining('not an absolute path') });
  });
});

describe('CORE_PROFILE.args with a lab root', () => {
  it('a lab core gets --lab-root after its other flags', () => {
    expect(CORE_PROFILE.args(12480, { ...base, labRoot: '/scratch/run' })).toEqual([
      '--port',
      '12480',
      '--use-dummy-device',
      '--lab-root',
      '/scratch/run',
    ]);
  });

  it('a production core never gets --lab-root, even when one is set', () => {
    const args = CORE_PROFILE.args(9998, { ...base, coreBuild: 'production', crashLogDir: '/logs', labRoot: '/scratch/run' });
    expect(args).not.toContain('--lab-root');
    expect(args).toEqual(['--port', '9998', '--use-dummy-device', '--crash-log', '/logs']);
  });

  it('no lab root, no flag (the pre-S-509 lab launch)', () => {
    expect(CORE_PROFILE.args(12480, base)).toEqual(['--port', '12480', '--use-dummy-device']);
    expect(CORE_PROFILE.args(12480, { ...base, labRoot: null })).toEqual(['--port', '12480', '--use-dummy-device']);
  });
});
