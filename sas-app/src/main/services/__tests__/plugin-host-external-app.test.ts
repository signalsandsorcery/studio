/**
 * Tests for the SDK 3.15.0 `automateExternalApp` host method on the
 * external-app mixin (plugin-host-mixins/external-app.ts).
 *
 * `child_process.execFile` is mocked so no real osascript ever runs; every
 * test asserts on the AppleScript the host WOULD have sent and on how the
 * mixin maps the mocked outcome back to an ExternalAppResult:
 *
 * - capability gate: no `externalApps`, or `app` not in the list → denied
 *   before any script is issued
 * - non-macOS platforms → unsupported-platform, no script
 * - windowTitle parsing ('' for no window)
 * - menuClick: disabled → exactly one (probe) script and no click; enabled →
 *   probe then click; not-found and app-not-running mappings
 * - keystroke: script carries `keystroke`/`key code` + modifiers; unsupported
 *   key refused locally
 * - accessibility-denied mapping from osascript stderr
 * - AppleScript literal escaping: a quote in `app` or a menu title cannot
 *   break out of the string literal
 */

import { describe, it, expect, beforeEach, afterAll, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

const mockTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-plugin-extapp-'));
const mockExecFile = jest.fn() as MockFn;

jest.mock('child_process', () => ({
  ...jest.requireActual<typeof import('child_process')>('child_process'),
  execFile: (...args: unknown[]) => mockExecFile(...args),
}));

jest.mock('../../../shared/paths', () => ({
  ...jest.requireActual<typeof import('../../../shared/paths')>('../../../shared/paths'),
  getConsistentUserDataPath: jest.fn(() => mockTmpRoot),
}));

jest.mock('electron', () => ({
  safeStorage: { isEncryptionAvailable: jest.fn().mockReturnValue(false) },
  BrowserWindow: { getAllWindows: jest.fn().mockReturnValue([]) },
  dialog: {},
  shell: { openExternal: jest.fn(), openPath: jest.fn() },
}));

jest.mock('uuid', () => ({ v4: jest.fn().mockReturnValue('test-uuid') }));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve({})),
  onSharedEngineEvent: jest.fn().mockImplementation(() => () => undefined),
}));

jest.mock('../plugin-preset-service', () => ({
  PluginPresetService: jest.fn().mockImplementation(() => ({})),
}));

jest.mock('../../toast-helper', () => ({ showToast: jest.fn() }));
jest.mock('../metrics-logger', () => ({ logMetricsEvent: jest.fn() }));

// Cuts the llm-service → gateway-client → clerk-oauth → electron-store chain
// (wants a live Electron `app` at import time).
jest.mock('../llm-service', () => ({
  LLMService: {
    getInstance: jest.fn().mockReturnValue({
      isAvailable: jest.fn().mockReturnValue(false),
    }),
  },
}));

// Import after mocks
import { PluginHostImpl } from '../plugin-host-impl';
import {
  asString,
  classifyOsascriptFailure,
  ERR_APP_NOT_RUNNING,
  ERR_NOT_FOUND,
  menuItemReference,
} from '../plugin-host-mixins/external-app';

const PLUGIN_ID = 'test-plugin';
const APP = 'Synthesizer V Studio 2 Pro';

/** One mocked osascript outcome. */
interface Outcome {
  stdout?: string;
  /** When set, the callback gets an Error carrying this stderr. */
  stderr?: string;
  /** Simulate child_process killing the child on timeout. */
  killed?: boolean;
}

type ExecCb = (error: Error | null, stdout: string, stderr: string) => void;

/** Script the Nth execFile call was given (`osascript -e <script>`). */
function sentScript(n: number): string {
  const call = mockExecFile.mock.calls[n];
  expect(call).toBeDefined();
  const [bin, args] = call as [string, string[], unknown, ExecCb];
  expect(bin).toBe('/usr/bin/osascript');
  expect(args[0]).toBe('-e');
  return args[1] as string;
}

/** Feed successive execFile calls the given outcomes (per-script handler optional). */
function respondWith(...outcomes: Outcome[]): void {
  let i = 0;
  mockExecFile.mockImplementation((...args: unknown[]) => {
    const cb = args[3] as ExecCb;
    const o = outcomes[Math.min(i, outcomes.length - 1)] ?? {};
    i += 1;
    if (o.stderr !== undefined) {
      const err = Object.assign(new Error(`Command failed: ${o.stderr}`), { killed: o.killed === true, code: 1 });
      cb(err, '', o.stderr);
    } else {
      cb(null, o.stdout ?? '', '');
    }
  });
}

function makeHost(externalApps?: string[]): PluginHostImpl {
  const host = new PluginHostImpl(PLUGIN_ID, { maxTracks: 16 });
  host._setCapabilities(externalApps ? { externalApps } : {});
  return host;
}

describe('PluginHostImpl.automateExternalApp (SDK 3.15.0)', () => {
  // osascript is macOS-only: every test but the platform gate runs as darwin, whatever OS runs jest.
  const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform');

  beforeEach(() => {
    jest.clearAllMocks();
    mockExecFile.mockReset();
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  });

  afterAll(() => {
    if (hostPlatform) Object.defineProperty(process, 'platform', hostPlatform);
    fs.rmSync(mockTmpRoot, { recursive: true, force: true });
  });

  // =========================================================================
  // Gates
  // =========================================================================

  describe('capability gate', () => {
    it('denies when the manifest declares no externalApps — no script is issued', async () => {
      const host = makeHost();
      const res = await host.automateExternalApp({ app: APP, action: 'windowTitle' });
      expect(res).toMatchObject({ ok: false, platform: 'darwin', reason: 'capability-denied' });
      expect(res.detail).toContain('capabilities.externalApps');
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it('denies an app that is not in the list (exact match, no prefix/case slack)', async () => {
      const host = makeHost(['Some Other App', 'synthesizer v studio 2 pro']);
      const res = await host.automateExternalApp({ app: APP, action: 'activate' });
      expect(res).toMatchObject({ ok: false, reason: 'capability-denied' });
      expect(res.detail).toContain('"Some Other App"');
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it('lets a declared app through', async () => {
      const host = makeHost([APP]);
      respondWith({ stdout: '' });
      const res = await host.automateExternalApp({ app: APP, action: 'activate' });
      expect(res).toEqual({ ok: true, platform: 'darwin' });
      expect(mockExecFile).toHaveBeenCalledTimes(1);
      expect(sentScript(0)).toContain(`tell process "${APP}"`);
      expect(sentScript(0)).toContain('set frontmost to true');
    });
  });

  describe('platform gate', () => {
    const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');

    afterAll(() => {
      if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
    });

    it.each(['win32', 'linux'] as const)('%s → unsupported-platform, no script', async (platform) => {
      const host = makeHost([APP]);
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      try {
        const res = await host.automateExternalApp({ app: APP, action: 'windowTitle' });
        expect(res).toMatchObject({ ok: false, platform, reason: 'unsupported-platform' });
      } finally {
        if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
      }
      expect(mockExecFile).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // windowTitle
  // =========================================================================

  describe('windowTitle', () => {
    it('returns the front window title without the trailing newline', async () => {
      const host = makeHost([APP]);
      respondWith({ stdout: 'My Song.svp\n' });
      const res = await host.automateExternalApp({ app: APP, action: 'windowTitle' });
      expect(res).toEqual({ ok: true, platform: 'darwin', title: 'My Song.svp' });
      const script = sentScript(0);
      expect(script).toContain(`tell process "${APP}"`);
      expect(script).toContain('window 1');
      expect(script).toContain(`exists process "${APP}"`);
    });

    it("returns '' when the app has no window (script answers empty)", async () => {
      const host = makeHost([APP]);
      respondWith({ stdout: '\n' });
      const res = await host.automateExternalApp({ app: APP, action: 'windowTitle' });
      expect(res).toEqual({ ok: true, platform: 'darwin', title: '' });
    });

    it('maps our app-not-running marker to app-not-running', async () => {
      const host = makeHost([APP]);
      respondWith({ stderr: `12:34: execution error: app-not-running (${ERR_APP_NOT_RUNNING})` });
      const res = await host.automateExternalApp({ app: APP, action: 'windowTitle' });
      expect(res).toMatchObject({ ok: false, platform: 'darwin', reason: 'app-not-running' });
    });

    it("maps Apple's own \"Can't get process\" (-1728) to app-not-running too", async () => {
      const host = makeHost([APP]);
      respondWith({ stderr: `execution error: System Events got an error: Can’t get process "${APP}". (-1728)` });
      const res = await host.automateExternalApp({ app: APP, action: 'windowTitle' });
      expect(res).toMatchObject({ ok: false, reason: 'app-not-running' });
    });
  });

  // =========================================================================
  // menuClick
  // =========================================================================

  describe('menuClick', () => {
    it('does NOT click a disabled item: one probe script, no click script', async () => {
      const host = makeHost([APP]);
      respondWith({ stdout: 'false\n' });
      const res = await host.automateExternalApp({ app: APP, action: 'menuClick', menuPath: ['File', 'Save'] });
      expect(res).toEqual({ ok: true, platform: 'darwin', enabled: false });
      expect(mockExecFile).toHaveBeenCalledTimes(1);
      const probe = sentScript(0);
      expect(probe).toContain('return enabled of menu item "Save" of menu 1 of menu bar item "File" of menu bar 1');
      expect(probe).not.toMatch(/\bclick\b/);
    });

    it('clicks an enabled item: probe then click', async () => {
      const host = makeHost([APP]);
      respondWith({ stdout: 'true\n' }, { stdout: '' });
      const res = await host.automateExternalApp({ app: APP, action: 'menuClick', menuPath: ['File', 'Save'] });
      expect(res).toEqual({ ok: true, platform: 'darwin', enabled: true });
      expect(mockExecFile).toHaveBeenCalledTimes(2);
      expect(sentScript(0)).toContain('return enabled of');
      expect(sentScript(1)).toContain('click menu item "Save" of menu 1 of menu bar item "File" of menu bar 1');
      expect(sentScript(1)).toContain(`tell process "${APP}"`);
    });

    it('addresses nested submenus via `menu 1 of menu item`', async () => {
      const host = makeHost([APP]);
      respondWith({ stdout: 'true\n' }, { stdout: '' });
      await host.automateExternalApp({
        app: APP,
        action: 'menuClick',
        menuPath: ['File', 'Export', 'Export and Overwrite'],
      });
      const expectedRef =
        'menu item "Export and Overwrite" of menu 1 of menu item "Export" of menu 1 of menu bar item "File" of menu bar 1';
      expect(menuItemReference(['File', 'Export', 'Export and Overwrite'])).toBe(expectedRef);
      expect(sentScript(0)).toContain(`exists ${expectedRef}`);
      expect(sentScript(1)).toContain(`click ${expectedRef}`);
    });

    it('maps our not-found marker to not-found (no click attempted)', async () => {
      const host = makeHost([APP]);
      respondWith({ stderr: `execution error: not-found (${ERR_NOT_FOUND})` });
      const res = await host.automateExternalApp({ app: APP, action: 'menuClick', menuPath: ['File', 'Nope'] });
      expect(res).toMatchObject({ ok: false, platform: 'darwin', reason: 'not-found' });
      expect(mockExecFile).toHaveBeenCalledTimes(1);
    });

    it('refuses an empty menuPath locally (reason error, no script)', async () => {
      const host = makeHost([APP]);
      const res = await host.automateExternalApp({ app: APP, action: 'menuClick', menuPath: [] });
      expect(res).toMatchObject({ ok: false, reason: 'error' });
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it('surfaces an unexpected probe reply as error rather than clicking', async () => {
      const host = makeHost([APP]);
      respondWith({ stdout: 'maybe\n' });
      const res = await host.automateExternalApp({ app: APP, action: 'menuClick', menuPath: ['File', 'Save'] });
      expect(res).toMatchObject({ ok: false, reason: 'error' });
      expect(mockExecFile).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // keystroke
  // =========================================================================

  describe('keystroke', () => {
    it('activates the app, then sends `keystroke` with the modifiers', async () => {
      const host = makeHost([APP]);
      respondWith({ stdout: '' });
      const res = await host.automateExternalApp({
        app: APP,
        action: 'keystroke',
        key: 'b',
        modifiers: ['command', 'option'],
      });
      expect(res).toEqual({ ok: true, platform: 'darwin' });
      const script = sentScript(0);
      expect(script).toContain(`tell process "${APP}" to set frontmost to true`);
      expect(script).toContain('keystroke "b" using {command down, option down}');
      // Activation precedes the keystroke.
      expect(script.indexOf('set frontmost to true')).toBeLessThan(script.indexOf('keystroke "b"'));
    });

    it('maps key names to key codes / space, with and without modifiers', async () => {
      const host = makeHost([APP]);
      respondWith({ stdout: '' });
      await host.automateExternalApp({ app: APP, action: 'keystroke', key: 'return' });
      expect(sentScript(0)).toMatch(/\n\s*key code 36\n/);
      expect(sentScript(0)).not.toContain('using');

      await host.automateExternalApp({ app: APP, action: 'keystroke', key: 'escape', modifiers: ['shift'] });
      expect(sentScript(1)).toContain('key code 53 using {shift down}');

      await host.automateExternalApp({ app: APP, action: 'keystroke', key: 'tab', modifiers: ['control'] });
      expect(sentScript(2)).toContain('key code 48 using {control down}');

      await host.automateExternalApp({ app: APP, action: 'keystroke', key: 'space' });
      expect(sentScript(3)).toContain('keystroke " "');
    });

    it('refuses an unsupported key or modifier locally (no script)', async () => {
      const host = makeHost([APP]);
      const bad = await host.automateExternalApp({ app: APP, action: 'keystroke', key: 'F5' });
      expect(bad).toMatchObject({ ok: false, reason: 'error' });
      expect(bad.detail).toContain('F5');

      const badMod = await host.automateExternalApp({
        app: APP,
        action: 'keystroke',
        key: 'a',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        modifiers: ['meta' as any],
      });
      expect(badMod).toMatchObject({ ok: false, reason: 'error' });
      expect(mockExecFile).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // Failure mapping
  // =========================================================================

  describe('osascript failure mapping', () => {
    it('accessibility-denied from "not allowed assistive access" (-25211), with the remedy', async () => {
      const host = makeHost([APP]);
      respondWith({
        stderr: 'execution error: System Events got an error: osascript is not allowed assistive access. (-25211)',
      });
      const res = await host.automateExternalApp({ app: APP, action: 'activate' });
      expect(res).toMatchObject({ ok: false, platform: 'darwin', reason: 'accessibility-denied' });
      expect(res.detail).toContain('Privacy & Security');
      expect(res.detail).toContain('Accessibility');
    });

    it('accessibility-denied from the legacy -1719 wording', () => {
      expect(classifyOsascriptFailure('System Events got an error: Access for assistive devices is disabled. (-1719)'))
        .toMatchObject({ reason: 'accessibility-denied' });
    });

    it('our markers win over Apple wording; anything else is `error` carrying the stderr', () => {
      expect(classifyOsascriptFailure(`execution error: app-not-running (${ERR_APP_NOT_RUNNING})`))
        .toMatchObject({ reason: 'app-not-running' });
      expect(classifyOsascriptFailure(`execution error: not-found (${ERR_NOT_FOUND})`))
        .toMatchObject({ reason: 'not-found' });
      expect(classifyOsascriptFailure('execution error: Something odd happened. (-10000)'))
        .toEqual({ reason: 'error', detail: 'execution error: Something odd happened. (-10000)' });
    });

    it('a killed (timed-out) child is reported as error mentioning the timeout', async () => {
      const host = makeHost([APP]);
      respondWith({ stderr: '', killed: true });
      const res = await host.automateExternalApp({ app: APP, action: 'activate' });
      expect(res).toMatchObject({ ok: false, reason: 'error' });
      expect(res.detail).toMatch(/timed out/i);
    });

    it('never throws: an unknown action is an `error` result', async () => {
      const host = makeHost([APP]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const res = await host.automateExternalApp({ app: APP, action: 'explode' } as any);
      expect(res).toMatchObject({ ok: false, reason: 'error' });
      expect(mockExecFile).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // AppleScript literal escaping (injection resistance)
  // =========================================================================

  describe('AppleScript string escaping', () => {
    it('asString escapes backslashes and double quotes', () => {
      expect(asString('plain')).toBe('"plain"');
      expect(asString('a"b')).toBe('"a\\"b"');
      expect(asString('a\\b')).toBe('"a\\\\b"');
      expect(asString('line\nbreak')).toBe('"line\\nbreak"');
    });

    it('a quote in `app` cannot close the literal', async () => {
      const evilApp = 'Evil" & (do shell script "id") & "';
      const host = makeHost([evilApp]);
      respondWith({ stdout: '' });
      await host.automateExternalApp({ app: evilApp, action: 'activate' });
      const script = sentScript(0);
      // The whole name is ONE escaped literal …
      expect(script).toContain('tell process "Evil\\" & (do shell script \\"id\\") & \\""');
      // … and the raw, unescaped form never appears.
      expect(script).not.toContain('tell process "Evil" &');
      expect(script).not.toContain('(do shell script "id")');
    });

    it('a quote or backslash in a menu title cannot close the literal', async () => {
      const host = makeHost([APP]);
      respondWith({ stdout: 'true\n' }, { stdout: '' });
      await host.automateExternalApp({
        app: APP,
        action: 'menuClick',
        menuPath: ['File', 'Say "Hi"\\Now'],
      });
      for (const n of [0, 1]) {
        const script = sentScript(n);
        expect(script).toContain('menu item "Say \\"Hi\\"\\\\Now" of menu 1 of menu bar item "File" of menu bar 1');
        expect(script).not.toContain('"Say "Hi"');
      }
    });
  });
});
