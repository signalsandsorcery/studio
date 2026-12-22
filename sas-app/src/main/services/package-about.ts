/**
 * What the package says about itself, for anything main tells a person or an agent about this app's version and
 * licence: package.json's `version` and `license`. One source, so the app cannot say one thing and the package
 * another.
 *
 * The file is found from this module's own place (three folders up, in the source tree, in `dist` and inside the
 * packaged archive alike) and not from `app.getAppPath()`, which is the script's folder when Electron is started on
 * a script, as the tests start it.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { PackageAbout } from '../../shared/preview/preview-limitations';

let cached: PackageAbout | undefined;

export function packageAbout(): PackageAbout {
  if (cached) return cached;
  const text = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'package.json'), 'utf8');
  const pkg = JSON.parse(text) as { version?: unknown; license?: unknown };
  if (typeof pkg.version !== 'string' || typeof pkg.license !== 'string') {
    throw new Error('package.json names no version or no license');
  }
  cached = { version: pkg.version, licence: pkg.license };
  return cached;
}
