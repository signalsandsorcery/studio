/**
 * E12: the system's sound settings, opened from Settings → Audio ("Change device …"). One launcher per OS:
 *
 * - macOS: the Sound pane's URL (as before);
 * - Windows: `ms-settings:sound`;
 * - Linux: the desktop's own sound settings, the first found on `PATH`: GNOME Settings (`gnome-control-center sound`),
 *   KDE's audio page (`systemsettings kcm_pulseaudio`), then `pavucontrol`. None found: the caller says so.
 *
 * A Linux launcher is spawned detached with `shell: false` and `string[]` arguments, its output ignored.
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { shell } from 'electron';

export type SoundSettingsLauncher = { kind: 'url'; url: string } | { kind: 'program'; command: string; args: string[] };

/** The Linux candidates, in order. */
export const LINUX_SOUND_SETTINGS: ReadonlyArray<{ command: string; args: string[] }> = [
  { command: 'gnome-control-center', args: ['sound'] },
  { command: 'systemsettings', args: ['kcm_pulseaudio'] },
  { command: 'pavucontrol', args: [] },
];

/** `command`'s absolute path on `searchPath` (a `PATH` value), or null. */
export function findOnPath(command: string, searchPath: string, isExecutable: (p: string) => boolean): string | null {
  for (const dir of searchPath.split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, command);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function executable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** The launcher for `platform`, or null when this machine has none (Linux without any of the candidates). */
export function soundSettingsLauncher(
  platform: NodeJS.Platform,
  searchPath: string = process.env.PATH ?? '',
  isExecutable: (p: string) => boolean = executable
): SoundSettingsLauncher | null {
  if (platform === 'darwin') return { kind: 'url', url: 'x-apple.systempreferences:com.apple.preference.sound' };
  if (platform === 'win32') return { kind: 'url', url: 'ms-settings:sound' };
  if (platform === 'linux') {
    for (const c of LINUX_SOUND_SETTINGS) {
      const found = findOnPath(c.command, searchPath, isExecutable);
      if (found) return { kind: 'program', command: found, args: c.args };
    }
  }
  return null;
}

/** Opens the system's sound settings: whether it did, and with what (or why not). */
export async function openSoundSettings(platform: NodeJS.Platform = process.platform): Promise<{ opened: boolean; via?: string; error?: string }> {
  const launcher = soundSettingsLauncher(platform);
  if (!launcher) {
    return { opened: false, error: 'No sound settings app was found (GNOME Settings, KDE System Settings or pavucontrol)' };
  }
  try {
    if (launcher.kind === 'url') {
      await shell.openExternal(launcher.url);
      return { opened: true, via: launcher.url };
    }
    const child = spawn(launcher.command, launcher.args, { detached: true, stdio: 'ignore', shell: false });
    child.on('error', () => undefined);
    child.unref();
    return { opened: true, via: path.basename(launcher.command) };
  } catch (err) {
    return { opened: false, error: err instanceof Error ? err.message : String(err) };
  }
}
