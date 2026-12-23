/** @jest-environment node */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, jest } from '@jest/globals';

const mockApp = { isPackaged: true, whenReady: jest.fn(async () => undefined), exit: jest.fn(), commandLine: { hasSwitch: () => false, getSwitchValue: () => '' }, getPath: () => '/nowhere', getAppPath: () => '/nowhere', on: jest.fn() };
const mockBox = jest.fn();
jest.mock('electron', () => ({ app: mockApp, dialog: { showErrorBox: mockBox } }));
jest.mock('../index', () => { (globalThis as { indexLoaded?: boolean }).indexLoaded = true; return {}; });

import { CORE_PROFILE } from '../services/engine-profile';
import { AudioEngineManager } from '../services/audio-engine-manager';
import { MISSING_ENGINE_REFUSAL, missingEngineRefusal, packagedEnginePath } from '../missing-engine-guard';

describe('an app packaged without its engine', () => {
  const resources = process.resourcesPath;
  afterEach(() => { Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true }); });

  it('refuses only a packaged app whose engine file is absent, and says where a complete copy is', () => {
    expect(missingEngineRefusal(true, '/r', () => false)).toBe(MISSING_ENGINE_REFUSAL);
    expect(missingEngineRefusal(true, '/r', () => true)).toBeNull();
    expect(missingEngineRefusal(false, '/r', () => false)).toBeNull();
    expect(MISSING_ENGINE_REFUSAL).toContain('https://signalsandsorcery.com');
  });

  it.each([['darwin', 'arm64', 'arm64/sas-core'], ['linux', 'x64', 'x86_64/sas-core'], ['win32', 'x64', 'win32-x64/sas-core.exe']])(
    'looks for the very file the engine manager starts: %s %s',
    (platform, arch, file) => {
      const real = { platform: process.platform, arch: process.arch };
      const be = (p: string, a: string): void => {
        Object.defineProperty(process, 'platform', { value: p, configurable: true });
        Object.defineProperty(process, 'arch', { value: a, configurable: true });
      };
      Object.defineProperty(process, 'resourcesPath', { value: '/r', configurable: true });
      const started = (AudioEngineManager.prototype as unknown as { getBinaryPath(p: unknown): string }).getBinaryPath;
      try {
        be(platform, arch);
        expect(packagedEnginePath('/r')).toBe(path.join('/r/sas-core', file));
        expect(started.call(AudioEngineManager.prototype, CORE_PROFILE)).toBe(packagedEnginePath('/r'));
      } finally {
        be(real.platform, real.arch);
      }
    },
  );

  it('the entry point says so and exits before the app loads', async () => {
    Object.defineProperty(process, 'resourcesPath', { value: path.join(fs.realpathSync(__dirname), 'no-resources'), configurable: true });
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await import('../main-entry');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(error).toHaveBeenCalledWith(MISSING_ENGINE_REFUSAL);
    expect(mockApp.exit).toHaveBeenCalledWith(1);
    expect((globalThis as { indexLoaded?: boolean }).indexLoaded).toBeUndefined();
    error.mockRestore();
  });
});
