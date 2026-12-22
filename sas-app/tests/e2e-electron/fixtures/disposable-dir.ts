/**
 * The Electron fixture empties its data folder before every launch, and the folder's path can come from the
 * environment (LAB_DATA_DIR). So the fixture deletes only a folder it made itself: one that is missing, empty, or
 * carries its marker file. Anything else is refused untouched, whatever the variable says.
 */
import * as fs from 'fs/promises';
import * as path from 'path';

export const DISPOSABLE_MARKER = '.sas-e2e-data';

/** The folder the fixture always used before the path became configurable; earlier runs left it without a marker. */
export const LEGACY_DATA_DIR = '/tmp/sas-e2e-test-data';

/** Reads the code off the error itself: an fs error can come from another realm, where `instanceof Error` is false. */
function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

/** Empty `dir` for a new run and mark it, or throw without touching it when it is not the fixture's own folder. */
export async function resetDisposableDir(dir: string): Promise<void> {
  if (!path.isAbsolute(dir)) {
    throw new Error(`The E2E data folder must be an absolute path (got "${dir}").`);
  }
  const resolved = path.resolve(dir);
  let entries: string[] = [];
  try {
    entries = await fs.readdir(resolved);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const ours = entries.length === 0 || entries.includes(DISPOSABLE_MARKER) || resolved === LEGACY_DATA_DIR;
  if (!ours) {
    throw new Error(
      `Refusing to delete "${resolved}": it is not empty and this fixture did not create it (no ${DISPOSABLE_MARKER} file). ` +
        'Point LAB_DATA_DIR at a new folder, or remove this one yourself.'
    );
  }
  await fs.rm(resolved, { recursive: true, force: true });
  await fs.mkdir(resolved, { recursive: true });
  await fs.writeFile(path.join(resolved, DISPOSABLE_MARKER), 'Created by the Electron E2E fixture. Safe to delete.\n');
}
