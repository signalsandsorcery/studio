/**
 * S-483 (doc 12 §2.2 "Finder package"): macOS `open-file` for a `.sasproject` (a double-click in Finder, a drop on
 * the Dock icon, `open -a`) or a project file (`.sasproject.zip`). The event can fire before the app is ready, so requests queue until the boot marks the
 * opener ready; then each one goes through the one open path. Only the newest queued request is kept (a user who
 * double-clicks three packages during boot means the last). Anything else is ignored here.
 *
 * Under the flag off the open itself refuses with doc 12 §1.1's message (core-project-session.ts), which the opener
 * shows; nothing else happens.
 */

import * as path from 'path';

import { isLegacyProjectPath, isProjectArchivePath, isSasprojectPath, projectPathToOpen } from '../../shared/types/project-ref';

export type OpenFileOpener = (packagePath: string) => Promise<void>;

let opener: OpenFileOpener | null = null;
let pending: string | null = null;
/** One is being opened: a later one waits for it, and the last asked for is the one that is open in the end. */
let opening = false;

/** True when the path is one this router handles (the caller then preventDefault()s the event). */
export function isOpenFileCandidate(filePath: string): boolean {
  // D-672: a legacy project (.sas / .sasproj) is handled too, so its refusal is told instead of the open vanishing
  // A project exported as one file comes here when it is dropped on the app. Another zip is refused in words.
  return isSasprojectPath(filePath) || isLegacyProjectPath(filePath) || isProjectArchivePath(filePath);
}

/** Queue or run an open-file request. Returns false for a path this router does not handle. */
export function requestOpenFile(asked: string): boolean {
  const filePath = projectPathToOpen(asked);
  if (!isOpenFileCandidate(filePath)) return false;
  if (!opener || opening) {
    pending = filePath;
    return true;
  }
  void run(opener, filePath);
  return true;
}

/**
 * The song named on a command line, whole: Windows and Linux hand a song dropped on the app's icon over this way, to a new
 * process or (through `second-instance`) to the running one, and send no `open-file`. The last one wins, as in the queue.
 * `cwd` is the folder a relative path is meant from: the starting process's, not this one's.
 */
export function songFromCommandLine(argv: readonly string[], cwd: string): string | null {
  const named = argv.slice(1).filter((a) => !a.startsWith('-')).map(projectPathToOpen).filter(isOpenFileCandidate);
  const last = named[named.length - 1];
  return last === undefined ? null : path.resolve(cwd, last);
}

/** The boot is done: run the queued request (if any) and every later one through `fn`. */
export function markOpenFileReady(fn: OpenFileOpener): void {
  opener = fn;
  const queued = pending;
  pending = null;
  if (queued) void run(fn, queued);
}

async function run(fn: OpenFileOpener, filePath: string): Promise<void> {
  opening = true;
  for (let next: string | null = filePath, last = ''; next && next !== last; last = next, next = pending, pending = null) {
    try {
      await fn(next);
    } catch (err) {
      console.warn(`[OpenFile] opening ${next} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  opening = false;
}

/** Test seam. */
export function _resetOpenFileForTests(): void {
  opener = null;
  pending = null;
  opening = false;
}

/** What the Finder opener needs (index.ts wires the app's; re-read S-H: testable here). */
export interface CoreOpenFileOpenerDeps {
  /** Runs `fn` under the project-transition guard ('open-file'). */
  runExclusive(label: string, fn: () => Promise<{ success: boolean; error?: string }>): Promise<{ success: boolean; error?: string }>;
  /** The unsaved-changes prompt for the outgoing project: 'cancelled' aborts. */
  promptSave(): Promise<string>;
  /** The one open path, with the loading overlay up (re-read N7). */
  open(packagePath: string, discardUnsaved: boolean): Promise<{ success: boolean; error?: string }>;
  showError(message: string): void;
  /** D-672: a legacy project (.sas / .sasproj) was opened from Finder: tell the refusal; nothing is read. */
  refuseLegacy?(): void;
}

/** The Finder opener: refuse a legacy file before any prompt; else prompt, then open, under the guard. */
export function makeCoreOpenFileOpener(d: CoreOpenFileOpenerDeps): OpenFileOpener {
  return async (packagePath: string): Promise<void> => {
    if (!isSasprojectPath(packagePath) && isLegacyProjectPath(packagePath)) {
      d.refuseLegacy?.();
      return;
    }
    const result = await d.runExclusive(packagePath, async () => {
      const gate = await d.promptSave();
      if (gate === 'cancelled') return { success: false, error: 'Open cancelled' };
      return d.open(packagePath, gate === 'discarded');
    });
    if (!result.success && result.error !== 'Open cancelled') d.showError(result.error ?? 'Unknown error');
  };
}
