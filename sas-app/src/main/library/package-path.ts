/**
 * S-483: the canonical key of a package path, in a leaf module with no SQLite (red team S5). The core project session
 * and the legacy open path import it at load time; keeping it out of library-index.ts keeps better-sqlite3 out of that
 * module graph (a flag-off app never loads the library driver, and suites that mock `fs` are unaffected).
 */

import * as fs from 'fs';
import * as path from 'path';

/**
 * The canonical key for a package path: its realpath when it exists (every symlink resolved, as the core resolves
 * it), else the realpath of the nearest existing parent plus the rest, so a removed package keeps the key it had.
 */
export function canonicalPackagePath(p: string): string {
  const abs = path.resolve(p.replace(/[/\\]+$/, ''));
  const tail: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(cur), ...[...tail].reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}
