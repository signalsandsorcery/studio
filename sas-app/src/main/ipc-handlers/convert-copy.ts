/**
 * S-550 slice A5 (note §3, §0.3 G8): the IPC of "Open a copy in the new engine…". Three channels, each a click of
 * Steve's (ledger: `user-approval`; no agent tool reaches them):
 *   - `convertCopy:dry-run` {projectId}: a run with `--dry-run` (writes nothing but its temp folder, which it deletes);
 *     answers the report the sheet shows first;
 *   - `convertCopy:make` {projectId}: the same run, making the copy; answers where it is and whether the app may open
 *     it now (G8: only when no legacy project is loaded; otherwise the sheet shows "Open the copy");
 *   - `convertCopy:cancel`: stops a run (the quit hook's bounded stop).
 * The real run's dependencies (paths, the engine mode, the loaded project, the copy tool, the v1 scan cache's
 * instruments) are built here, outside the convert modules (T2 holds them to no runtime client).
 */

import { app, ipcMain } from 'electron';
import { execFileSync } from 'child_process';
import * as path from 'path';
import { abortConvertRunForQuit, runConvert, type ConvertMode, type ConvertOutcome, type ConvertRunDeps } from '../services/convert/convert-run';
import { copyVerdict, dataPartsNotCarriedOf, lanesDerivedOf, unrestorableOf, type CopyVerdict, type UnrestorableItem } from '../../shared/convert/copy-report';
import type { StageAReport } from '../services/convert/plan-builder';

export const CONVERT_COPY_CHANNELS = ['convertCopy:dry-run', 'convertCopy:make', 'convertCopy:cancel'] as const;

export type ConvertCopyAnswer =
  | { ok: true; mode: ConvertMode; dest: string; report: StageAReport; stageB: unknown; verdict: CopyVerdict; openNow: boolean; lanesDerived: number | null; unrestorable: UnrestorableItem[]; dataPartsNotCarried: string[] }
  | { ok: false; errorCode: string; error: string };

/** A process's start time as `ps` reports it (the sweep's identity check), or null when there is no such process. */
export function psStartTime(pid: number): string | null {
  try {
    const out = execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    return out === '' ? null : out;
  } catch {
    return null;
  }
}

/** The app's resources folder (dev: `<sas-app>/resources`; packaged: process.resourcesPath). */
export function resourcesRoot(): string {
  if (app.isPackaged) return process.resourcesPath;
  const appPath = app.getAppPath();
  const root = appPath.endsWith(path.join('dist', 'main')) ? path.resolve(appPath, '..', '..') : appPath;
  return path.join(root, 'resources');
}

/** One click: a dry run or a make. */
export async function convertCopy(projectId: unknown, mode: ConvertMode, deps?: ConvertRunDeps): Promise<ConvertCopyAnswer> {
  if (typeof projectId !== 'string' || projectId === '') return { ok: false, errorCode: 'INVALID_PARAMS', error: 'Which project?' };
  if (!deps) return { ok: false, errorCode: 'COPY_IMPORT_REVIEW_REQUIRED', error: 'Rust candidate copy import requires a reviewed isolated source snapshot; the live legacy database is not opened.' };
  const d = deps;
  const out: ConvertOutcome = await runConvert(projectId, mode, d);
  if (!out.ok) return { ok: false, errorCode: out.errorCode, error: out.error };
  const derived = lanesDerivedOf(out.stageB);
  return { ok: true, mode, dest: out.dest, report: out.stageA, stageB: out.stageB, verdict: copyVerdict(out.stageA), openNow: mode === 'make' && d.loadedLegacyProject() === null, lanesDerived: derived ? derived.length : null, unrestorable: unrestorableOf(out.stageB, out.stageA.source.nameShown, out.frozenTracks), dataPartsNotCarried: dataPartsNotCarriedOf(out.stageB) };
}

export function installConvertCopyIpc(): void {
  ipcMain.handle('convertCopy:dry-run', (_e, projectId: unknown) => convertCopy(projectId, 'dry-run'));
  ipcMain.handle('convertCopy:make', (_e, projectId: unknown) => convertCopy(projectId, 'make'));
  ipcMain.handle('convertCopy:cancel', async () => {
    await abortConvertRunForQuit();
    return { ok: true };
  });
}
