/**
 * Save As: from the path the OS save dialog returned to the path the copy is written at, and whether the user
 * confirmed replacing the project that is already there (ADR 0006 C-7 amendment 3, the app half).
 *
 * The rule: `replace: true` reaches the core only when the user confirmed that exact final path.
 *   - The OS dialog asks its own question about the path it returns (macOS and Windows always; Linux because the
 *     dialog is opened with `showOverwriteConfirmation`). When that path is already the final one and something is
 *     there, the user has confirmed it.
 *   - When the app appends `.sasproject`, the dialog confirmed nothing about the longer name. If that name exists the
 *     app asks its own question: it neither refuses nor assumes.
 *   - A name that holds nothing is a plain Save As, never a replace. If a project appears there before the copy, the
 *     core answers `SAVE_AS_EXISTS`: nobody confirmed replacing it.
 *
 * Pure but for the two seams, so the rule is tested without a dialog.
 */

import * as path from 'path';
import { isSasprojectPath, SASPROJECT_EXTENSION } from '../../shared/types/project-ref';

export type SaveAsChoice =
  | { ok: true; target: string; replace: boolean }
  | { ok: false; cancelled: true };

export interface SaveAsTargetDeps {
  /** Something (a folder, a file or a link) is at this path now. */
  exists(target: string): Promise<boolean>;
  /** The app's own question, asked only when it appended the extension: replace what is at `target`? */
  confirmReplace(target: string): Promise<boolean>;
}

/** The dialog properties every Save As picker passes: Linux asks before it returns an existing name. */
export const SAVE_AS_DIALOG_PROPERTIES = ['showOverwriteConfirmation'] as const;

export async function resolveSaveAsTarget(picked: string, deps: SaveAsTargetDeps): Promise<SaveAsChoice> {
  const exact = isSasprojectPath(picked);
  const target = exact ? picked : `${picked}.${SASPROJECT_EXTENSION}`;
  if (!(await deps.exists(target))) return { ok: true, target, replace: false };
  // The OS dialog's question was about the path it returned: the final path only when nothing was appended.
  if (exact) return { ok: true, target, replace: true };
  return (await deps.confirmReplace(target)) ? { ok: true, target, replace: true } : { ok: false, cancelled: true };
}

/** The words of the app's own question (the extension gap). */
export function replaceQuestion(target: string): { message: string; detail: string; buttons: [string, string] } {
  const name = path.basename(target);
  const folder = path.basename(path.dirname(target)) || path.dirname(target);
  return {
    message: `“${name}” already exists. Do you want to replace it?`,
    detail: `A project with the same name already exists in “${folder}”. Replacing it deletes the project that is there now.`,
    buttons: ['Replace', 'Cancel'],
  };
}
