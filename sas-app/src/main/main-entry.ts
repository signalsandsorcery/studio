/** Keep ordinary main's eager imports out of the packaged-smoke bootstrap path. */
import { smokeRequested } from './packaged-smoke-guard';
import { readSmokeContract } from './packaged-smoke-contract';
import { requirePassedSmokeReview } from './packaged-smoke-review';
import { app, BrowserWindow, dialog } from 'electron';
import { appImageCommand, becomeAppImageCommand } from './appimage-command';
import { appImageSandboxRefusal, refuseStart, sandboxSwitchedOff } from './appimage-sandbox-guard';
import { linuxGlibcRefusal } from './linux-glibc-guard';
import { missingEngineRefusal } from './missing-engine-guard';
import { answerUnseenDialogs, enterServerMode, serverModeProblem, serverModeRequested } from './server-mode';
import { runStemModelCommand, stemModelCommand } from './stem-model-command';

/**
 * Source integration is not native confinement evidence. The smoke path stays refused (PACKAGED_SMOKE_CUTOVER_PENDING)
 * unless the adapter placed a PASSED smoke-sandbox review in the validated control directory (S-871 P12).
 */
export function requireReviewedSmokeLaunch(control: string, uid: number): void {
  requirePassedSmokeReview(control, uid);
}

async function enter(): Promise<void> {
  // An AppImage asked for `sas`: the command runs as Node, with no window and no web content, so before the checks of those.
  const words = appImageCommand(process.platform, process.env, process.argv);
  if (words) becomeAppImageCommand(words);
  // E12: an AppImage copy with Chromium's sandbox off never starts (first, before anything else loads).
  const refusal = appImageSandboxRefusal(process.platform, process.env,
    () => sandboxSwitchedOff(process.argv, name => app.commandLine.hasSwitch(name)));
  if (refusal) { await refuseStart(refusal); return; }
  // #579: a Linux too old for the bundled engine (glibc below the floor) says so instead of failing to start it.
  const tooOld = linuxGlibcRefusal(process.platform);
  if (tooOld) { await refuseStart(tooOld); return; }
  // Without a window: its checks pass before anything else loads, and it sets the env the API reads.
  if (serverModeRequested(process.argv, process.env)) {
    const problem = serverModeProblem(process.platform, process.env, app.commandLine.getSwitchValue('ozone-platform'));
    if (problem) { await refuseStart(problem); return; }
    enterServerMode(process.env);
    if (process.platform === 'darwin') app.setActivationPolicy('accessory'); // before the Dock hears of it
    answerUnseenDialogs(dialog, () => BrowserWindow.getAllWindows().some((win) => !win.isDestroyed() && win.isVisible()));
  }
  if (!smokeRequested(process.env)) {
    const command = stemModelCommand(process.argv);
    if (!command) {
      const noEngine = missingEngineRefusal(app.isPackaged, process.resourcesPath);
      if (noEngine) { await refuseStart(noEngine); return; }
      await import('./index');
      return;
    }
    if (command === 'invalid') {
      await refuseStart('Use --stem-model=status or --stem-model=install.');
      return;
    }
    if (process.platform === 'linux' && app.commandLine.getSwitchValue('ozone-platform') !== 'headless') {
      await refuseStart('Pass --ozone-platform=headless with --stem-model on Linux.');
      return;
    }
    const { StemSplitterInstallerService } = await import('./services/stem-splitter-installer');
    const { result, exitCode } = await runStemModelCommand(command, StemSplitterInstallerService);
    await new Promise<void>(resolve => process.stdout.write(JSON.stringify(result) + '\n', () => resolve()));
    app.exit(exitCode);
    return;
  }
  if (process.platform !== 'darwin' || !process.getuid) throw new Error('Packaged smoke requires Darwin ownership');
  const validated = readSmokeContract(process.env, { uid: process.getuid(), pid: process.pid, execPath: process.execPath, resourcesPath: process.resourcesPath });
  requireReviewedSmokeLaunch(validated.contract.control, process.getuid());
  const { runPackagedSmoke } = await import('./packaged-smoke-runtime');
  await runPackagedSmoke(validated);
}
void enter().catch((error: unknown) => {
  // Never print the contract/key/body or initialize ordinary crash/storage services on bootstrap failure.
  if (smokeRequested(process.env)) console.error('Packaged/main startup refused; no release proof produced');
  // An ordinary start has nothing of the kind to hide, and without the reason nobody can help.
  else console.error('Signals & Sorcery could not start:', error);
  process.exit(1);
});
