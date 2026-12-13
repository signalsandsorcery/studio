import * as fs from 'fs';
import * as path from 'path';
import type { ClonePassDeps } from '../../clone-pass';

// Supply flags only for generated regular files explicitly listed by the fixture.
export function syntheticCloneDeps(root: string, files: readonly string[]): ClonePassDeps {
  const fixtureRoot = fs.realpathSync(root);
  const known = new Set(files.map(file => {
    const real = fs.realpathSync(file);
    const relative = path.relative(fixtureRoot, real);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative) || !fs.lstatSync(real).isFile()) {
      throw new Error(`Not a generated file inside the fixture root: ${file}`);
    }
    return real;
  }));
  return { flagsOf: async paths => new Map(paths.map(file => [file, known.has(file) ? 0 : null])) };
}
