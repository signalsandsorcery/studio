/**
 * Windows-simulation regression test for the Ableton export root.
 *
 * The root must mirror Live's per-user extension storage on EACH OS. The
 * original constant hardcoded the mac ~/Library path with no platform
 * branch, so Windows exports "succeeded" into a directory Live never reads.
 */

import * as os from 'os';
import * as path from 'path';
import {
  ABLETON_EXPORT_ROOT,
  getAbletonExtensionsDataRoot,
} from '../ableton-export-service';

describe('getAbletonExtensionsDataRoot', () => {
  it('uses %APPDATA%\\Ableton on win32', () => {
    const root = getAbletonExtensionsDataRoot(
      'win32',
      { APPDATA: 'C:\\Users\\steve\\AppData\\Roaming' },
      'C:\\Users\\steve',
    );
    expect(root).toBe(
      path.win32.join('C:\\Users\\steve\\AppData\\Roaming', 'Ableton', 'Extensions Data'),
    );
    expect(root).not.toContain('Library');
  });

  it('falls back to homedir AppData/Roaming on win32 without APPDATA', () => {
    const root = getAbletonExtensionsDataRoot('win32', {}, 'C:\\Users\\steve');
    expect(root).toBe(
      path.win32.join('C:\\Users\\steve', 'AppData', 'Roaming', 'Ableton', 'Extensions Data'),
    );
  });

  it('uses ~/Library/Application Support/Ableton on darwin', () => {
    const root = getAbletonExtensionsDataRoot('darwin', {}, '/Users/steve');
    expect(root).toBe('/Users/steve/Library/Application Support/Ableton/Extensions Data');
  });

  it('never mixes the two roots (the original bug: mac path on Windows)', () => {
    const win = getAbletonExtensionsDataRoot('win32', {}, 'C:\\Users\\steve');
    expect(win).not.toContain('Application Support');
  });
});

describe('ABLETON_EXPORT_ROOT', () => {
  it('is the extension id inside the platform storage root', () => {
    expect(ABLETON_EXPORT_ROOT).toBe(
      path.join(
        getAbletonExtensionsDataRoot(process.platform, process.env, os.homedir()),
        'signals--sorcery.sas-ableton-extension',
      ),
    );
  });
});
