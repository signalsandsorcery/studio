/**
 * Unit tests for cli-installer pure helpers.
 *
 * Only the shell-escape / wrapper-generation / parse / conflict-detection
 * logic is exercised here — no osascript, no filesystem writes, no
 * actual admin prompt. Those seams are deliberately small in the
 * service so integration happens downstream.
 */

import {
  shellEscape,
  generateWrapperScript,
  parseWrapperMetadata,
  detectConflict,
  buildInstallScript,
  buildUninstallScript,
  SYMLINK_PATH,
  PATHS_D_FILE,
  USER_LOCAL_PATH,
  ADMIN_PROMPT,
  UNINSTALL_PROMPT,
} from '../cli-installer';
import * as os from 'os';
import * as path from 'path';

describe('shellEscape', () => {
  it('wraps a plain string in single quotes', () => {
    expect(shellEscape('abc')).toBe("'abc'");
  });

  it('escapes embedded single quotes with the standard "\'\\\'\'" sequence', () => {
    expect(shellEscape("it's")).toBe("'it'\\''s'");
  });

  it('leaves spaces, ampersands, and $ literal inside single quotes', () => {
    expect(shellEscape('/Applications/Signals & Sorcery.app')).toBe(
      "'/Applications/Signals & Sorcery.app'"
    );
    expect(shellEscape('hello $world')).toBe("'hello $world'");
  });

  it('handles the empty string', () => {
    expect(shellEscape('')).toBe("''");
  });

  it('roundtrips through generate + parse for nasty paths', () => {
    const gnarly = "/Volumes/It's A Weird \"Drive\" & Path/Signals & Sorcery.app/Contents/MacOS/Signals & Sorcery";
    const script = generateWrapperScript({
      appExe: gnarly,
      cliEntry: '/x/y/z.js',
      version: '1.0.0',
    });
    const parsed = parseWrapperMetadata(script);
    expect(parsed).not.toBeNull();
    expect(parsed!.appExe).toBe(gnarly);
  });
});

describe('generateWrapperScript', () => {
  const defaultParams = {
    appExe: '/Applications/Signals & Sorcery.app/Contents/MacOS/Signals & Sorcery',
    cliEntry:
      '/Applications/Signals & Sorcery.app/Contents/Resources/app.asar/dist/cli/sas.js',
    version: '2.39.0',
  };

  it('starts with a bash shebang', () => {
    expect(generateWrapperScript(defaultParams).startsWith('#!/bin/bash\n')).toBe(true);
  });

  it('embeds the installer marker so parse can identify it later', () => {
    expect(generateWrapperScript(defaultParams)).toContain('# sas-installer:v1');
  });

  it('sets ELECTRON_RUN_AS_NODE=1 before exec', () => {
    const out = generateWrapperScript(defaultParams);
    const runAsNodeIdx = out.indexOf('ELECTRON_RUN_AS_NODE=1');
    const execIdx = out.indexOf('exec ');
    expect(runAsNodeIdx).toBeGreaterThan(-1);
    expect(execIdx).toBeGreaterThan(runAsNodeIdx);
  });

  it('guards against a missing app binary before exec', () => {
    expect(generateWrapperScript(defaultParams)).toContain(
      '[ ! -x "$APP_EXE" ]'
    );
  });

  it('single-quotes the app and CLI paths', () => {
    const out = generateWrapperScript(defaultParams);
    expect(out).toContain(
      `APP_EXE='/Applications/Signals & Sorcery.app/Contents/MacOS/Signals & Sorcery'`
    );
    expect(out).toContain(
      `CLI_ENTRY='/Applications/Signals & Sorcery.app/Contents/Resources/app.asar/dist/cli/sas.js'`
    );
  });

  it('forwards all user args via "$@"', () => {
    expect(generateWrapperScript(defaultParams)).toMatch(/exec "\$APP_EXE" "\$CLI_ENTRY" "\$@"/);
  });

  it('sanitises the version string into the comment (no injection)', () => {
    const out = generateWrapperScript({
      ...defaultParams,
      // eslint-disable-next-line no-useless-escape
      version: '2.39.0\nrm -rf /',
    });
    expect(out).not.toContain('rm -rf');
  });
});

describe('parseWrapperMetadata', () => {
  it('returns null for content missing the installer marker', () => {
    expect(parseWrapperMetadata('#!/bin/bash\nexit 0\n')).toBeNull();
  });

  it('returns null for an installer-tagged file missing APP_EXE', () => {
    expect(parseWrapperMetadata('# sas-installer:v1\nCLI_ENTRY=\'/x\'\n')).toBeNull();
  });

  it('recovers both paths from a generated script', () => {
    const params = {
      appExe: '/Applications/Signals & Sorcery.app/Contents/MacOS/Signals & Sorcery',
      cliEntry: '/Applications/Signals & Sorcery.app/Contents/Resources/app.asar/dist/cli/sas.js',
      version: '2.39.0',
    };
    const parsed = parseWrapperMetadata(generateWrapperScript(params));
    expect(parsed).toEqual({ appExe: params.appExe, cliEntry: params.cliEntry });
  });

  it('decodes single-quote escaping introduced by shellEscape', () => {
    const tricky = "/Volumes/Jim's Drive/Signals & Sorcery.app/Contents/MacOS/Signals & Sorcery";
    const params = {
      appExe: tricky,
      cliEntry: '/x',
      version: '1.0',
    };
    const parsed = parseWrapperMetadata(generateWrapperScript(params));
    expect(parsed!.appExe).toBe(tricky);
  });

  it('returns null for a tagged file with an unquoted APP_EXE (hand-edited)', () => {
    const input =
      '#!/bin/bash\n# sas-installer:v1\nAPP_EXE=/bare/path\nCLI_ENTRY=\'/x\'\nexec "$APP_EXE" "$CLI_ENTRY" "$@"\n';
    expect(parseWrapperMetadata(input)).toBeNull();
  });
});

describe('detectConflict', () => {
  it('labels Homebrew installs on Apple Silicon', () => {
    expect(detectConflict('/opt/homebrew/Cellar/sas/1.0.0/bin/sas').owner).toBe('Homebrew');
  });

  it('labels Homebrew installs on Intel', () => {
    expect(detectConflict('/usr/local/Cellar/sas/1.0.0/bin/sas').owner).toBe('Homebrew');
  });

  it('labels Nix installs', () => {
    expect(detectConflict('/nix/store/abcd-sas/bin/sas').owner).toBe('Nix');
  });

  it('labels other macOS apps', () => {
    expect(detectConflict('/Applications/SomeOtherApp.app/Contents/MacOS/sas').owner).toBe(
      'another macOS app'
    );
  });

  it('does not flag our own app bundle as foreign', () => {
    // Our app bundle path is never passed through detectConflict because
    // our wrapper would parse as ours first — but if it were, the
    // "Signals & Sorcery" substring must short-circuit the app-collision
    // branch.
    expect(
      detectConflict(
        '/Applications/Signals & Sorcery.app/Contents/Resources/app.asar/dist/cli/sas.js'
      ).owner
    ).toBe('another tool');
  });

  it('falls back to "another tool" for unknown paths', () => {
    expect(detectConflict('/tmp/random/sas').owner).toBe('another tool');
  });
});

describe('buildInstallScript', () => {
  const wrapper = '#!/bin/bash\n# sas-installer:v1\nexit 0\n';
  const pathsD = '/usr/local/bin\n';
  const sentinel = 'SAS_EOF_FIXED';

  it('creates the install dirs with set -e so failures abort', () => {
    const out = buildInstallScript(wrapper, pathsD, sentinel);
    expect(out).toMatch(/^set -e/m);
    expect(out).toContain('install -d /usr/local/bin');
    expect(out).toContain('install -d /etc/paths.d');
  });

  it('writes the wrapper atomically via .tmp + mv -f', () => {
    const out = buildInstallScript(wrapper, pathsD, sentinel);
    expect(out).toContain(`${shellEscape(SYMLINK_PATH)}.tmp`);
    expect(out).toContain(`mv -f ${shellEscape(SYMLINK_PATH)}.tmp ${shellEscape(SYMLINK_PATH)}`);
  });

  it('chmods the wrapper to 0755 before mv', () => {
    const out = buildInstallScript(wrapper, pathsD, sentinel);
    const chmodIdx = out.indexOf('chmod 0755');
    const mvIdx = out.indexOf('mv -f');
    expect(chmodIdx).toBeGreaterThan(-1);
    expect(chmodIdx).toBeLessThan(mvIdx);
  });

  it('uses heredoc sentinels so wrapper content is not re-evaluated', () => {
    const out = buildInstallScript(wrapper, pathsD, sentinel);
    // Both heredocs should use a SINGLE-QUOTED tag so bash doesn't expand $vars inside
    const heredocOpens = out.match(new RegExp(`<<'${sentinel}'`, 'g')) || [];
    expect(heredocOpens.length).toBe(2);
  });

  it('writes the paths.d file with 0644 readability', () => {
    expect(buildInstallScript(wrapper, pathsD, sentinel)).toContain(
      `chmod 0644 ${shellEscape(PATHS_D_FILE)}`
    );
  });
});

describe('buildUninstallScript', () => {
  it('removes both files with rm -f (no error if missing)', () => {
    const out = buildUninstallScript();
    expect(out).toMatch(/^set -e/m);
    expect(out).toContain(`rm -f ${shellEscape(SYMLINK_PATH)}`);
    expect(out).toContain(`rm -f ${shellEscape(PATHS_D_FILE)}`);
  });
});

describe('USER_LOCAL_PATH', () => {
  it('is under the user\'s home directory, at .local/bin/sas', () => {
    expect(USER_LOCAL_PATH).toBe(path.join(os.homedir(), '.local', 'bin', 'sas'));
  });

  it('is not the same path as the system-wide install', () => {
    expect(USER_LOCAL_PATH).not.toBe(SYMLINK_PATH);
  });
});

describe('ADMIN_PROMPT / UNINSTALL_PROMPT', () => {
  it('explains WHAT the privilege is used for (the /usr/local/bin write)', () => {
    expect(ADMIN_PROMPT).toMatch(/\/usr\/local\/bin/);
  });

  it('explains WHY (agent/CLI use from any terminal)', () => {
    expect(ADMIN_PROMPT.toLowerCase()).toMatch(/terminal/);
  });

  it('tells the user how to UNDO the install', () => {
    // Must reference the Preferences path the user navigates to to reverse the action.
    expect(ADMIN_PROMPT).toMatch(/Developer Tools|Settings/);
  });

  it('does not include characters that AppleScript escaping cannot handle', () => {
    // AppleScript double-quoted literals escape backslash and
    // double-quote; everything else (including backticks and $) is
    // literal. Assert the two things that WOULD break escaping aren't
    // present — bare " and unescaped \.
    expect(ADMIN_PROMPT.replace(/\\\\/g, '').replace(/\\"/g, '')).not.toContain('"');
    expect(UNINSTALL_PROMPT.replace(/\\\\/g, '').replace(/\\"/g, '')).not.toContain('"');
  });

  it('UNINSTALL_PROMPT references removal, not install', () => {
    expect(UNINSTALL_PROMPT.toLowerCase()).toMatch(/remove|uninstall/);
    expect(UNINSTALL_PROMPT.toLowerCase()).not.toMatch(/install(?!.*remove)/);
  });
});
