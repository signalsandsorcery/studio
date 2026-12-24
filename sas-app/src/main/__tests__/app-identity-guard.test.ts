/**
 * @jest-environment node
 *
 * D-769 rename, phase 1 (display strings only): the app's IDENTITY must not move.
 *
 * Electron derives `app.name` from package.json: a top-level `productName` wins, else `name`. `app.name` names the
 * userData folder (`~/Library/Application Support/signals-and-sorcery`: the database, projects, logs, settings) and
 * the safeStorage keychain service ("signals-and-sorcery Safe Storage": every stored sign-in token). A top-level
 * `productName` or an `app.setName()` call would silently move both, and users would lose their data and tokens.
 * `build.productName` names the .app bundle, its executable and the artifacts release.js and the smoke scripts expect.
 * The display name lives in src/shared/constants/app-display-name.ts and changes only what people read.
 */
import * as fs from 'fs';
import * as path from 'path';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';

const APP_ROOT = path.resolve(__dirname, '../../..');
/** A test build has a name of its own; no published app contains these files (scripts/__tests__/trial-panels-guard.test.ts). */
const TEST_BUILD = path.join(APP_ROOT, 'src/main/trial/');

interface PackageJson {
  name?: string;
  productName?: string;
  build?: { productName?: string; appId?: string; nsis?: { shortcutName?: string; uninstallDisplayName?: string } };
}

const pkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')) as PackageJson;

/** Source text with block and line comments removed (comments may name the call they forbid). */
function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__' && entry.name !== 'node_modules') out.push(...sourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe('app identity (D-769 phase 1: the display name moves, the identity does not)', () => {
  it('package.json has no top-level productName (it would rename app.name, userData and the keychain service)', () => {
    expect(Object.prototype.hasOwnProperty.call(pkg, 'productName')).toBe(false);
  });

  it("package.json name stays 'signals-and-sorcery' (app.name: userData and \"signals-and-sorcery Safe Storage\")", () => {
    expect(pkg.name).toBe('signals-and-sorcery');
  });

  it("build.productName stays 'Signals & Sorcery' and appId is unchanged (bundle, executable, artifact names)", () => {
    expect(pkg.build?.productName).toBe('Signals & Sorcery');
    expect(pkg.build?.appId).toBe('com.stevehiehn.signals-and-sorcery');
  });

  it('the display name is "Signals & Sorcery Studio", and the Windows shortcut and uninstall entry use it', () => {
    expect(APP_DISPLAY_NAME).toBe('Signals & Sorcery Studio');
    expect(pkg.build?.nsis?.shortcutName).toBe(APP_DISPLAY_NAME);
    expect(pkg.build?.nsis?.uninstallDisplayName).toBe(APP_DISPLAY_NAME);
  });

  it('no app source calls app.setName() (it moves userData and the keychain service like a productName)', () => {
    const offenders = sourceFiles(path.join(APP_ROOT, 'src')).filter((file) => !file.startsWith(TEST_BUILD) && /\bapp\.setName\s*\(/.test(withoutComments(fs.readFileSync(file, 'utf8'))));
    expect(offenders.map((f) => path.relative(APP_ROOT, f))).toEqual([]);
  });
});
