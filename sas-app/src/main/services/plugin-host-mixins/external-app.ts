import { execFile } from 'child_process';
import type {
  ExternalAppPlatform,
  ExternalAppRequest,
  ExternalAppResult,
} from '../../../shared/types/plugin-sdk.types';
import type { PluginHostImplCore } from '../plugin-host-impl';
import { APP_DISPLAY_NAME } from '../../../shared/constants/app-display-name';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/** `reason` values `automateExternalApp` reports when `ok` is false (SDK 3.15.0). */
export type ExternalAppFailureReason =
  | 'unsupported-platform'
  | 'capability-denied'
  | 'accessibility-denied'
  | 'app-not-running'
  | 'not-found'
  | 'error';

type ExternalAppModifier = 'command' | 'shift' | 'option' | 'control';

const OSASCRIPT_BIN = '/usr/bin/osascript';
const OSASCRIPT_TIMEOUT_MS = 15_000;

/**
 * Our OWN AppleScript error numbers, raised by the scripts below via
 * `error "…" number N` so the failure class travels on a number we chose
 * rather than on Apple's error wording. (Accessibility denial is the one
 * condition System Events raises BEFORE any of our checks can run — see
 * classifyOsascriptFailure.)
 */
export const ERR_APP_NOT_RUNNING = 9001;
export const ERR_NOT_FOUND = 9002;

const ACCESSIBILITY_REMEDY =
  `${APP_DISPLAY_NAME} is not allowed to control other applications. Enable "Signals & Sorcery" (the app's name in macOS) under ` +
  'System Settings → Privacy & Security → Accessibility, then try again.';

/** macOS virtual key codes for the key NAMES `keystroke` accepts. */
const KEY_CODES: Record<string, number> = { return: 36, escape: 53, tab: 48 };

const MODIFIER_WORDS: Record<ExternalAppModifier, string> = {
  command: 'command down',
  shift: 'shift down',
  option: 'option down',
  control: 'control down',
};

/**
 * Render `s` as an AppleScript string literal. Backslashes and double quotes
 * are escaped (raw line breaks folded into `\n` / `\r` escapes) so whatever a
 * plugin passes as an app name, menu title or key stays INSIDE the literal —
 * it can never close the quote and append script of its own.
 */
export function asString(s: string): string {
  const escaped = String(s)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
  return `"${escaped}"`;
}

/**
 * System Events reference for a menu item addressed by path: the first
 * element names a menu-bar item, each later one a menu item nested under the
 * previous element's `menu 1`. ['File','Export','Export and Overwrite'] →
 *   menu item "Export and Overwrite" of menu 1 of menu item "Export" of
 *   menu 1 of menu bar item "File" of menu bar 1
 */
export function menuItemReference(menuPath: readonly string[]): string {
  const [barItem, ...rest] = menuPath;
  let ref = `menu bar item ${asString(barItem ?? '')} of menu bar 1`;
  for (const item of rest) {
    ref = `menu item ${asString(item)} of menu 1 of ${ref}`;
  }
  return ref;
}

/**
 * Wrap `body` lines in `tell application "System Events" / tell process X`,
 * preceded by our own running-process check so a missing process fails on
 * ERR_APP_NOT_RUNNING instead of on Apple's wording.
 */
function tellProcess(app: string, body: readonly string[]): string {
  const proc = asString(app);
  return [
    'tell application "System Events"',
    `  if not (exists process ${proc}) then error "app-not-running" number ${ERR_APP_NOT_RUNNING}`,
    `  tell process ${proc}`,
    ...body.map((line) => `    ${line}`),
    '  end tell',
    'end tell',
  ].join('\n');
}

export function windowTitleScript(app: string): string {
  return tellProcess(app, [
    'if (count of windows) is 0 then return ""',
    'set t to name of window 1',
    'if t is missing value then return ""',
    'return t',
  ]);
}

export function activateScript(app: string): string {
  return tellProcess(app, ['set frontmost to true']);
}

/** Step 1 of menuClick: existence + enabled state, no click. */
export function menuEnabledScript(app: string, menuPath: readonly string[]): string {
  const ref = menuItemReference(menuPath);
  return tellProcess(app, [
    `if not (exists ${ref}) then error "not-found" number ${ERR_NOT_FOUND}`,
    `return enabled of ${ref}`,
  ]);
}

/** Step 2 of menuClick: the click itself (only issued once step 1 said enabled). */
export function menuClickScript(app: string, menuPath: readonly string[]): string {
  return tellProcess(app, [`click ${menuItemReference(menuPath)}`]);
}

/**
 * The `keystroke` / `key code` clause for a key + modifiers, or null when the
 * key is neither a single character nor a known key name.
 */
export function keystrokeClause(key: string, modifiers: readonly ExternalAppModifier[]): string | null {
  const using = modifiers.length > 0 ? ` using {${modifiers.map((m) => MODIFIER_WORDS[m]).join(', ')}}` : '';
  const name = key.toLowerCase();
  if (name === 'space') return `keystroke " "${using}`;
  if (Object.prototype.hasOwnProperty.call(KEY_CODES, name)) return `key code ${KEY_CODES[name]}${using}`;
  if (Array.from(key).length === 1) return `keystroke ${asString(key)}${using}`;
  return null;
}

export function keystrokeScript(app: string, clause: string): string {
  const proc = asString(app);
  return [
    'tell application "System Events"',
    `  if not (exists process ${proc}) then error "app-not-running" number ${ERR_APP_NOT_RUNNING}`,
    `  tell process ${proc} to set frontmost to true`,
    // Activation is asynchronous — give the target a moment to become
    // frontmost so the keystroke lands there and not on the previous app.
    '  delay 0.15',
    `  ${clause}`,
    'end tell',
  ].join('\n');
}

/**
 * Map an osascript failure to a `reason`. Our own error numbers come first
 * (structural, chosen above); the accessibility branch is the one place we
 * must read Apple's wording, because System Events raises it before any
 * script of ours executes (-25211 "not allowed assistive access" on current
 * macOS, -1719 "Access for assistive devices is disabled" historically).
 */
export function classifyOsascriptFailure(stderr: string): { reason: ExternalAppFailureReason; detail: string } {
  const text = stderr.trim();
  if (text.includes(`(${ERR_APP_NOT_RUNNING})`)) {
    return { reason: 'app-not-running', detail: 'The application is not running.' };
  }
  if (text.includes(`(${ERR_NOT_FOUND})`)) {
    return { reason: 'not-found', detail: 'No such menu item — check the menu path.' };
  }
  if (/assistive/i.test(text) || text.includes('(-25211)') || text.includes('(-1719)')) {
    return { reason: 'accessibility-denied', detail: `${ACCESSIBILITY_REMEDY} (${text})` };
  }
  if (/Can't get process/i.test(text) || text.includes('(-1728)')) {
    return { reason: 'app-not-running', detail: text };
  }
  return { reason: 'error', detail: text || 'osascript failed without output.' };
}

type OsascriptOutcome =
  | { ok: true; stdout: string }
  | { ok: false; stderr: string; timedOut: boolean };

function runOsascript(script: string): Promise<OsascriptOutcome> {
  return new Promise((resolve) => {
    try {
      execFile(
        OSASCRIPT_BIN,
        ['-e', script],
        { timeout: OSASCRIPT_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error) {
            const killed = (error as { killed?: boolean }).killed === true;
            resolve({ ok: false, stderr: String(stderr ?? '') || error.message, timedOut: killed });
            return;
          }
          resolve({ ok: true, stdout: String(stdout ?? '') });
        }
      );
    } catch (error: unknown) {
      resolve({ ok: false, stderr: error instanceof Error ? error.message : String(error), timedOut: false });
    }
  });
}

function currentPlatform(): ExternalAppPlatform {
  const p = process.platform;
  return p === 'darwin' || p === 'win32' ? p : 'linux';
}

/**
 * `automateExternalApp` (SDK 3.15.0): drive ONE named desktop application
 * through macOS accessibility (System Events via osascript). Gated by the
 * manifest's `capabilities.externalApps` — an exact-match list of process
 * names; nothing declared = nothing driveable. Never throws for automation
 * failures: every outcome is an ExternalAppResult with `ok` + `reason`.
 *
 * Why a mixin: PluginHostImplCore carries the manifest capabilities; this
 * file carries the whole automation surface so plugin-host-impl.ts only
 * composes it (mirrors scoped-data.ts).
 */
export function ExternalAppMethods<TBase extends GConstructor<PluginHostImplCore>>(Base: TBase) {
  return class extends Base {

  async automateExternalApp(request: ExternalAppRequest): Promise<ExternalAppResult> {
    const platform = currentPlatform();
    const fail = (reason: ExternalAppFailureReason, detail: string): ExternalAppResult =>
      ({ ok: false, platform, reason, detail });

    if (platform !== 'darwin') {
      return fail('unsupported-platform', `Desktop automation is macOS-only in this release (running on ${platform}).`);
    }

    const app = typeof request?.app === 'string' ? request.app : '';
    const allowed = this.capabilities.externalApps;
    if (!Array.isArray(allowed) || app === '' || !allowed.includes(app)) {
      const declared = Array.isArray(allowed) && allowed.length > 0 ? allowed.map((a) => `"${a}"`).join(', ') : 'none';
      return fail(
        'capability-denied',
        `Plugin "${this.pluginId}" may not drive "${app}": declare it in the manifest's capabilities.externalApps (declared: ${declared}).`
      );
    }

    switch (request.action) {
      case 'windowTitle': {
        const run = await runOsascript(windowTitleScript(app));
        if (!run.ok) return this.failFromOsascript(platform, run);
        return { ok: true, platform, title: run.stdout.replace(/\r?\n$/, '') };
      }

      case 'activate': {
        const run = await runOsascript(activateScript(app));
        if (!run.ok) return this.failFromOsascript(platform, run);
        return { ok: true, platform };
      }

      case 'menuClick': {
        const menuPath = request.menuPath;
        if (!Array.isArray(menuPath) || menuPath.length === 0 || !menuPath.every((p) => typeof p === 'string')) {
          return fail('error', 'menuClick needs a non-empty menuPath of strings, e.g. ["File", "Save"].');
        }
        const probe = await runOsascript(menuEnabledScript(app, menuPath));
        if (!probe.ok) return this.failFromOsascript(platform, probe);
        const enabled = probe.stdout.trim();
        if (enabled !== 'true' && enabled !== 'false') {
          return fail('error', `Unexpected reply while reading the menu item's enabled state: "${enabled}".`);
        }
        if (enabled === 'false') {
          // Disabled items are never clicked — the caller learns why nothing happened.
          return { ok: true, platform, enabled: false };
        }
        const click = await runOsascript(menuClickScript(app, menuPath));
        if (!click.ok) return this.failFromOsascript(platform, click);
        return { ok: true, platform, enabled: true };
      }

      case 'keystroke': {
        if (typeof request.key !== 'string' || request.key === '') {
          return fail('error', 'keystroke needs a `key`: a single character or one of return / escape / space / tab.');
        }
        const modifiers = request.modifiers ?? [];
        const badModifier = modifiers.find((m) => !Object.prototype.hasOwnProperty.call(MODIFIER_WORDS, m));
        if (badModifier !== undefined) {
          return fail('error', `Unknown modifier "${String(badModifier)}": use command / shift / option / control.`);
        }
        const clause = keystrokeClause(request.key, modifiers);
        if (clause === null) {
          return fail('error', `Unsupported key "${request.key}": pass a single character or one of return / escape / space / tab.`);
        }
        const run = await runOsascript(keystrokeScript(app, clause));
        if (!run.ok) return this.failFromOsascript(platform, run);
        return { ok: true, platform };
      }

      default:
        return fail('error', `Unknown action "${String((request as { action?: unknown }).action)}".`);
    }
  }

  private failFromOsascript(
    platform: ExternalAppPlatform,
    run: Extract<OsascriptOutcome, { ok: false }>
  ): ExternalAppResult {
    if (run.timedOut) {
      return {
        ok: false,
        platform,
        reason: 'error',
        detail: `osascript timed out after ${OSASCRIPT_TIMEOUT_MS / 1000} s — the target app may be showing a modal dialog.`,
      };
    }
    const { reason, detail } = classifyOsascriptFailure(run.stderr);
    return { ok: false, platform, reason, detail };
  }
  };
}
