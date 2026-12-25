/**
 * S-516 (core `s506-aclip` 06a3e84, ADR 0006 amendment 2026-11-06 N-c NC8; Steve, D-400: "Until you empty trash
 * (Recommended)"): the edits a core project's open set aside, as the user sees them: how many set-aside files the
 * package's `trash/` holds and how big they are. Read-only.
 *
 *   - `trash/` names are the relative path percent-encoded (`%` -> `%25`, `/` -> `%2F`), then `.<unix seconds>`
 *     (`package.rs` `trash_name`). A set-aside tail's original name is `<log>.tail-<from>-<last>`, `<log>` the
 *     project's `intents.jsonl` or an arrangement's `arrangement/<dir>/ops.jsonl` (`is_tail_file`). Those are kept,
 *     with every file they name, until the user empties the trash; the other entries (unreferenced files the GC moved
 *     there) age out on their own and are not counted.
 *   - S-527 (core `s506-aclip` 02cc131, S-520; Steve, D-400): emptying is the core's `project.emptyTrash {confirm:
 *     true}` -> `{success, files, bytes}`, only on the user's explicit "Empty set-aside edits" with a confirm naming
 *     what goes (core-project-session.ts `emptyCoreProjectTrash`). The core deletes every `trash/` entry, the
 *     set-aside tails included. The app never deletes anything under a package itself.
 *
 * A reader never locks (doc 09 §2.3): one `readdir` and a `stat` per entry, no file is opened.
 */

import * as fs from 'fs';
import * as path from 'path';

export interface CoreTrashEntry {
  /** The `trash/` file name. */
  name: string;
  size: number;
}

export interface CoreSetAsideSummary {
  /** Set-aside files (each holds the edits of one open's set-aside tail). */
  files: number;
  bytes: number;
  /** S-527: the core empties the trash on the user's explicit request (`project.emptyTrash`). */
  canEmpty: boolean;
}

const INTENTS_LOG = 'intents.jsonl';

function isLogPath(rel: string): boolean {
  return rel === INTENTS_LOG || (rel.startsWith('arrangement/') && rel.endsWith('/ops.jsonl'));
}

/** A `trash/` name's original relative path, or null when it is not one the core wrote. */
export function trashOriginal(name: string): string | null {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  if (!/^[0-9]+$/.test(name.slice(dot + 1))) return null;
  return name.slice(0, dot).replace(/%2F/g, '/').replace(/%25/g, '%');
}

/** Whether a `trash/` entry is a set-aside tail (`<log>.tail-<from>-<last>`): the core's `is_tail_file`. */
export function isSetAsideTail(name: string): boolean {
  const orig = trashOriginal(name);
  if (orig === null) return false;
  const at = orig.lastIndexOf('.tail-');
  if (at < 0) return false;
  return isLogPath(orig.slice(0, at)) && /^[0-9]+-[0-9]+$/.test(orig.slice(at + '.tail-'.length));
}

/** The set-aside files among `trash/`'s entries; null when there are none. Pure. */
export function summarizeSetAside(entries: readonly CoreTrashEntry[]): CoreSetAsideSummary | null {
  let files = 0;
  let bytes = 0;
  for (const e of entries) {
    if (!isSetAsideTail(e.name)) continue;
    files += 1;
    bytes += Number.isFinite(e.size) && e.size > 0 ? e.size : 0;
  }
  return files > 0 ? { files, bytes, canEmpty: true } : null;
}

/** The package's set-aside files (null: none, or `trash/` cannot be read). Never throws. */
export function readCoreSetAside(packagePath: string): CoreSetAsideSummary | null {
  const dir = path.join(packagePath, 'trash');
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const entries: CoreTrashEntry[] = [];
  for (const name of names) {
    if (!isSetAsideTail(name)) continue;
    try {
      const st = fs.lstatSync(path.join(dir, name));
      if (st.isFile()) entries.push({ name, size: st.size });
    } catch {
      /* gone since the readdir */
    }
  }
  return summarizeSetAside(entries);
}

/** A size for the user: whole MB from 1 MB, else KB (at least 1 KB). */
export function trashSizeText(bytes: number): string {
  const b = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  const mb = b / (1024 * 1024);
  return mb >= 1 ? `${Math.round(mb)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`;
}

/** The words the project's status shows beside the identity row (null: nothing set aside). */
export function setAsideText(s: CoreSetAsideSummary | null | undefined): string | null {
  if (!s) return null;
  const size = trashSizeText(s.bytes);
  return `${s.files === 1 ? '1 set of set-aside edits is' : `${s.files} sets of set-aside edits are`} kept in this project's trash (${size}) until you empty it.`;
}

// ---------------------------------------------------------------------------------------------------------------
// S-527: "Empty set-aside edits" (project.emptyTrash), the words around it
// ---------------------------------------------------------------------------------------------------------------

/** Everything `project.emptyTrash` deletes: every file in `trash/` (set-aside tails and the files the GC moved there). */
export interface CoreTrashTotals {
  files: number;
  bytes: number;
  /** The files of a damaged last save are among them: the engine puts a `manifest.json` there only for that. */
  damagedSave?: true;
}

/** The package's whole trash (null: `trash/` cannot be read). One readdir and an lstat per entry; never throws. */
export function readCoreTrashTotals(packagePath: string): CoreTrashTotals | null {
  const dir = path.join(packagePath, 'trash');
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  let files = 0;
  let bytes = 0;
  let damagedSave = false;
  for (const name of names) {
    try {
      const st = fs.lstatSync(path.join(dir, name));
      if (!st.isFile()) continue;
      files += 1;
      bytes += st.size;
      damagedSave ||= trashOriginal(name) === 'manifest.json';
    } catch {
      /* gone since the readdir */
    }
  }
  return { files, bytes, ...(damagedSave ? { damagedSave } : {}) };
}

function filesWord(n: number): string {
  return n === 1 ? '1 file' : `${n} files`;
}

/** The confirm the user answers before anything is deleted: it names the files and the bytes. Pure. */
export function emptyTrashQuestion(t: CoreTrashTotals, s: CoreSetAsideSummary | null): { message: string; detail: string; confirmLabel: string } {
  const tails = s?.files ?? 0;
  const sets = tails === 0 ? '' : tails === 1 ? ', 1 set of set-aside edits among them' : `, ${tails} sets of set-aside edits among them`;
  const kept = t.damagedSave ? 'The files of the last save, which was damaged, are among them: look first whether the project has your last changes. ' : '';
  return {
    message: "Empty this project's trash?",
    detail: `This deletes ${filesWord(t.files)} (${trashSizeText(t.bytes)}) for good${sets}. ${kept}Set-aside edits can't be restored after this. Nothing else in the project changes.`,
    confirmLabel: 'Empty set-aside edits',
  };
}

/** What the user reads after the core emptied the trash. Pure. */
export function emptyTrashDoneText(files: number, bytes: number): string {
  return files === 0 ? "The project's trash was already empty." : `Emptied the project's trash: ${filesWord(files)} deleted (${trashSizeText(bytes)} freed).`;
}

function detailsWhy(details: unknown): string | null {
  if (details === null || typeof details !== 'object') return null;
  const why = (details as Record<string, unknown>).why;
  return typeof why === 'string' && why !== '' ? why : null;
}

/**
 * The core's refusals of `project.emptyTrash`, in words (`control.rs` `project_empty_trash`): INVALID_PARAMS (no
 * explicit confirm), NO_PROJECT, READ_ONLY (no package, or read-only), ENGINE_BUSY `{why: "closing"}` (the app reads
 * it as PROJECT_CLOSING), TRASH_NOT_EMPTIED `{why}`. Pure.
 */
export function emptyTrashRefusalText(errorCode: string, error: string, details?: unknown): string {
  const why = detailsWhy(details);
  switch (errorCode) {
    case 'INVALID_PARAMS':
      return 'The engine empties the trash only on an explicit confirmation; nothing was deleted.';
    case 'NO_PROJECT':
      return 'No project is open in the engine, so there is no trash to empty.';
    case 'READ_ONLY':
      return `This project is read-only${why ? ` (${why})` : ''}, so its trash can't be emptied.`;
    case 'PROJECT_CLOSING':
      return 'The project is closing, so its trash was not emptied. Open it again and retry.';
    case 'ENGINE_BUSY':
      return why === 'closing' ? 'The project is closing, so its trash was not emptied. Open it again and retry.' : 'The engine is busy; nothing was deleted. Try again in a moment.';
    case 'TRASH_NOT_EMPTIED':
      return `The trash could not be emptied${why ? ` (${why})` : ''}. Some of its files may already be gone; the rest of the project is unchanged.`;
    case 'UNCERTAIN':
    case 'RPC_TIMEOUT':
      return 'The engine did not answer in time, so the trash may or may not have been emptied. Open the project menu again to see what is left.';
    case 'METHOD_NOT_FOUND':
      return "This engine can't empty a project's trash yet.";
    default:
      return `The trash could not be emptied: ${error}`;
  }
}
