/**
 * The `sas` command on Windows, for the first-run wizard and Settings: Studio's own `sas command add | remove | status`
 * does the work (cli/windows-command.ts), so that a window and a console do the same thing. No admin rights.
 */
import { execFile } from 'child_process';
import type { CliInstallStatus, InstallParams, InstallResult } from './cli-installer';

interface CommandState { installed: boolean; command: string; hiddenBy: string | null }

function sasCommand(verb: 'add' | 'remove' | 'status', { appExe, cliEntry }: InstallParams): Promise<CommandState> {
  return new Promise((done, failed) => {
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    execFile(appExe, [cliEntry, 'command', verb], { env, windowsHide: true, timeout: 90_000 }, (error, out, err) => {
      if (error) failed(new Error(err.trim().replace(/^sas: /, '') || error.message));
      else done(JSON.parse(out) as CommandState);
    });
  });
}

export async function windowsStatus(params: InstallParams): Promise<CliInstallStatus> {
  const state = await sasCommand('status', params);
  if (!state.installed) return { state: 'not-installed' };
  return {
    state: 'installed', location: 'user', installedAt: state.command, version: params.version,
    wrapperAppPath: params.appExe, wrapperCliEntry: params.cliEntry, requiresPathManualAdd: false, hiddenBy: state.hiddenBy,
  };
}

export async function windowsChange(verb: 'add' | 'remove', params: InstallParams): Promise<InstallResult> {
  try {
    return { ok: true, location: 'user', installedAt: (await sasCommand(verb, params)).command };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), code: 'write-failed' };
  }
}
