/**
 * Windows: the folder that Studio itself is installed in. Its uninstaller deletes that folder with all that is in it, and every
 * update runs the uninstaller. So nothing of the musician's is made there, and a project that is there already is told about.
 */
import * as path from 'path';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';
import { canonicalPackagePath } from '../library/package-path';

export function insideStudio(target: string): boolean {
  if (process.platform !== 'win32') return false;
  const studio = canonicalPackagePath(path.dirname(process.execPath)).toLowerCase();
  return `${canonicalPackagePath(target).toLowerCase()}${path.sep}`.startsWith(studio + path.sep);
}

/** Why `what` can't be made there, or null for any other place. */
export const insideStudioRefusal = (target: string, what: string): string | null => insideStudio(target)
  ? `${what} can't be kept in the folder that ${APP_DISPLAY_NAME} is installed in: the next update deletes everything there. Choose another folder.`
  : null;
