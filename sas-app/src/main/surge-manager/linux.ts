import { spawn } from 'node:child_process';
import { constants, promises as fs } from 'node:fs';
import { basename } from 'node:path';
import { app, dialog, type BrowserWindow, type OpenDialogOptions } from 'electron';
import type { PluginDescriptor } from '../../audio-engine/bridge-interface';
import { getActiveEngineProfile } from '../services/engine-profile';
import { handOffVerifiedPackage } from './linux/installer-stage';

const packageName = 'surge-xt-linux-x64-1.3.4.deb';
const packageHash = 'a6e55064487f624147d515b9ae5fc79a568b69746675b2083abde628ca7bb151';
const bundle = '/usr/lib/vst3/Surge XT.vst3';

function scanConfirmsSurge(scan: { ok: boolean; data?: PluginDescriptor[] }): boolean {
  return scan.ok && Array.isArray(scan.data) && scan.data.some(plugin =>
    plugin.name === 'Surge XT' && plugin.type === 'vst3' && plugin.isSynth && Boolean(plugin.pluginId));
}

export interface LinuxSurgeSetup {
  installedPath(): Promise<string | undefined>;
  confirmEngine(): Promise<boolean>;
  openInstaller(window: BrowserWindow | null): Promise<'opened' | 'cancelled'>;
}

async function isAccessible(file: string, mode: number): Promise<boolean> {
  try {
    await fs.access(file, mode);
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

function handOff(program: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { detached: true, stdio: 'ignore' });
    const timer = setTimeout(() => {
      child.unref();
      resolve();
    }, 700);
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`Ubuntu package installer exited with ${signal ?? code}.`));
    });
  });
}

export const linuxSurgeSetup: LinuxSurgeSetup = {
  async installedPath() {
    if (process.arch !== 'x64') return undefined;
    const bytes = await isAccessible(`${bundle}/Contents/x86_64-linux/Surge XT.so`, constants.R_OK);
    return bytes ? bundle : undefined;
  },
  async confirmEngine() {
    const profile = getActiveEngineProfile();
    if (profile.kind !== 'core' || (!app.isPackaged && process.env.SAS_CORE_LAB === '1')) return false;
    const { getSharedEngine } = await import('../../audio-engine/engine-client');
    const engine = await getSharedEngine();
    const scan = await engine.scanPlugins({ rescan: true });
    return scanConfirmsSurge(scan);
  },
  async openInstaller(window) {
    if (process.arch !== 'x64') throw new Error('This Surge XT package requires Linux x86-64.');
    const options: OpenDialogOptions = {
      title: 'Choose the Surge XT 1.3.4 Ubuntu package',
      buttonLabel: 'Open Package Installer',
      properties: ['openFile'],
      filters: [{ name: 'Debian package', extensions: ['deb'] }],
    };
    const selection = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    if (selection.canceled) return 'cancelled';
    const file = selection.filePaths[0];
    if (!file || basename(file) !== packageName) throw new Error(`Choose the official ${packageName} download.`);
    await handOffVerifiedPackage(file, app.getPath('temp'), packageHash, async stagedPackage => {
      if (await isAccessible('/usr/bin/gdebi-gtk', constants.X_OK)) {
        await handOff('/usr/bin/gdebi-gtk', [stagedPackage]);
      } else if (await isAccessible('/usr/bin/gnome-software', constants.X_OK)) {
        await handOff('/usr/bin/gnome-software', [`--local-filename=${stagedPackage}`]);
      } else {
        throw new Error('No supported Ubuntu package installer is available. Open the downloaded .deb with your package manager, then check again.');
      }
    });
    return 'opened';
  },
};
