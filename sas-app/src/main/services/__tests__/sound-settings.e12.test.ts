/**
 * E12: the system's sound settings per OS. macOS and Windows open a URL; Linux runs the first desktop sound settings
 * app found on PATH (GNOME Settings, then KDE, then pavucontrol), and says when there is none. No real program runs.
 */
jest.mock('electron', () => ({ shell: { openExternal: jest.fn(async () => undefined) } }));

import { describe, it, expect, jest } from '@jest/globals';
import { findOnPath, soundSettingsLauncher } from '../sound-settings';
import { notOnWindows } from '../../../test/helpers/not-on-windows';

const has = (...paths: string[]) => (p: string): boolean => paths.includes(p);

const onUnix = notOnWindows('Linux code reads the PATH as the running system writes it');

describe('the sound settings launcher (E12)', () => {
  it('macOS and Windows open their settings URL', () => {
    expect(soundSettingsLauncher('darwin', '', has())).toEqual({ kind: 'url', url: 'x-apple.systempreferences:com.apple.preference.sound' });
    expect(soundSettingsLauncher('win32', '', has())).toEqual({ kind: 'url', url: 'ms-settings:sound' });
  });

  onUnix('Linux takes GNOME Settings first, then KDE, then pavucontrol, by absolute path', () => {
    const path = '/usr/local/bin:/usr/bin';
    expect(soundSettingsLauncher('linux', path, has('/usr/bin/gnome-control-center', '/usr/bin/pavucontrol'))).toEqual({
      kind: 'program',
      command: '/usr/bin/gnome-control-center',
      args: ['sound'],
    });
    expect(soundSettingsLauncher('linux', path, has('/usr/bin/systemsettings'))).toEqual({
      kind: 'program',
      command: '/usr/bin/systemsettings',
      args: ['kcm_pulseaudio'],
    });
    expect(soundSettingsLauncher('linux', path, has('/usr/local/bin/pavucontrol'))).toEqual({
      kind: 'program',
      command: '/usr/local/bin/pavucontrol',
      args: [],
    });
  });

  it('Linux with none of them has no launcher', () => {
    expect(soundSettingsLauncher('linux', '/usr/bin', has())).toBeNull();
  });

  onUnix('a relative PATH entry is never searched', () => {
    expect(findOnPath('pavucontrol', 'bin:.:/usr/bin', has('bin/pavucontrol', 'pavucontrol'))).toBeNull();
    expect(findOnPath('pavucontrol', 'bin:/usr/bin', has('/usr/bin/pavucontrol'))).toBe('/usr/bin/pavucontrol');
  });
});
