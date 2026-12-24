/**
 * Tests for Plugin Protocol (sas-plugin://)
 *
 * Verifies:
 * - registerPluginScheme() calls protocol.registerSchemesAsPrivileged
 * - registerPluginProtocol() registers handler for sas-plugin scheme
 * - Security: blocks path traversal (paths outside plugins dir)
 * - Security: blocks disallowed extensions
 * - Security: rejects symlinks escaping plugins dir
 * - Returns 400 for empty path
 * - Returns 404 for missing files
 * - Returns 413 for files over 10MB
 * - Serves valid files via net.fetch
 * - URL decoding for encoded characters
 * - Scoped plugin IDs (@scope/name)
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import * as path from 'path';

// Polyfill Response and URL for the jsdom test environment.
// The plugin-protocol handler creates Response objects, which exist in
// Electron's main process but not in Jest's jsdom.
if (typeof globalThis.Response === 'undefined') {
  // Minimal Response polyfill that supports the constructor signature used by plugin-protocol
  class MockResponse {
    public readonly status: number;
    public readonly body: string;
    public readonly headers: Record<string, string>;
    constructor(body?: string, init?: { status?: number; headers?: Record<string, string> }) {
      this.body = body ?? '';
      this.status = init?.status ?? 200;
      this.headers = init?.headers ?? {};
    }
  }
  (globalThis as unknown as Record<string, unknown>).Response = MockResponse;
}

// Mock electron
const mockRegisterSchemesAsPrivileged = jest.fn();
const mockProtocolHandle = jest.fn();
const mockNetFetch = jest.fn();

jest.mock('electron', () => ({
  protocol: {
    registerSchemesAsPrivileged: (...args: unknown[]) => mockRegisterSchemesAsPrivileged(...args),
    handle: (...args: unknown[]) => mockProtocolHandle(...args),
  },
  net: {
    fetch: (...args: unknown[]) => mockNetFetch(...args),
  },
}));

// Mock plugin-loader to return a predictable plugins directory
const MOCK_PLUGINS_DIR = '/tmp/test-plugins';
jest.mock('../plugin-loader', () => ({
  getPluginsDirectory: () => MOCK_PLUGINS_DIR,
  pluginFile: (address: string) => path.join(MOCK_PLUGINS_DIR, address),
  ALLOWED_EXTENSIONS: new Set([
    '.js', '.css', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.json', '.woff', '.woff2',
  ]),
}));

// Mock fs with controllable behavior
const mockExistsSync = jest.fn<(p: string) => boolean>();
const mockRealpathSync = jest.fn<(p: string) => string>();
const mockStatSync = jest.fn<(p: string) => { size: number }>();

jest.mock('fs', () => ({
  existsSync: (p: string) => mockExistsSync(p),
  realpathSync: (p: string) => mockRealpathSync(p),
  statSync: (p: string) => mockStatSync(p),
  readFileSync: jest.fn(),
  readdirSync: jest.fn().mockReturnValue([]),
  mkdirSync: jest.fn(),
  rmSync: jest.fn(),
  cpSync: jest.fn(),
}));

// Import after mocks
import { registerPluginScheme, registerPluginProtocol } from '../plugin-protocol';

type ProtocolHandler = (request: { url: string }) => Response | Promise<Response>;

describe('Plugin Protocol', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockExistsSync.mockReturnValue(false);
    mockRealpathSync.mockImplementation((p: string) => p);
    mockStatSync.mockReturnValue({ size: 1024 });
  });

  // ─────────────────────────────────────────────────────────────────────
  // registerPluginScheme
  // ─────────────────────────────────────────────────────────────────────
  describe('registerPluginScheme', () => {
    it('registers sas-plugin scheme as privileged', () => {
      registerPluginScheme();

      expect(mockRegisterSchemesAsPrivileged).toHaveBeenCalledTimes(1);
      const args = mockRegisterSchemesAsPrivileged.mock.calls[0] as unknown[][];
      const schemes = args[0] as Array<{ scheme: string; privileges: Record<string, boolean> }>;
      expect(schemes[0].scheme).toBe('sas-plugin');
      expect(schemes[0].privileges.standard).toBe(true);
      expect(schemes[0].privileges.secure).toBe(true);
      expect(schemes[0].privileges.supportFetchAPI).toBe(true);
      expect(schemes[0].privileges.corsEnabled).toBe(true);
    });

    it('can be called multiple times without error', () => {
      registerPluginScheme();
      registerPluginScheme();
      expect(mockRegisterSchemesAsPrivileged).toHaveBeenCalledTimes(2);
    });
  });

  // ─────────────────────────────────────────────────────────────────────
  // registerPluginProtocol
  // ─────────────────────────────────────────────────────────────────────
  describe('registerPluginProtocol', () => {
    let handler: ProtocolHandler;

    beforeEach(() => {
      registerPluginProtocol();
      handler = mockProtocolHandle.mock.calls[0][1] as ProtocolHandler;
    });

    it('registers a handler for sas-plugin scheme', () => {
      expect(mockProtocolHandle).toHaveBeenCalledWith('sas-plugin', expect.any(Function));
    });

    // ─── Empty / malformed paths ──────────────────────────────────────
    describe('empty and malformed paths', () => {
      it('returns 400 for empty path (just ///)', () => {
        const response = handler({ url: 'sas-plugin:///' }) as Response;
        expect(response.status).toBe(400);
      });

      it('returns 400 for root path with no file', () => {
        const response = handler({ url: 'sas-plugin://' }) as Response;
        expect(response.status).toBe(400);
      });
    });

    // ─── Path traversal security ──────────────────────────────────────
    describe('security: path traversal', () => {
      it('blocks path traversal with ../', () => {
        const response = handler({ url: 'sas-plugin://../../etc/passwd' }) as Response;
        // Should be blocked — either 403 (traversal) or 403 (extension)
        expect(response.status).toBeGreaterThanOrEqual(400);
        expect(mockNetFetch).not.toHaveBeenCalled();
      });

      it('blocks encoded path traversal (%2F..)', () => {
        const response = handler({ url: 'sas-plugin://plugin/..%2F..%2Fetc%2Fpasswd' }) as Response;
        expect(response.status).toBeGreaterThanOrEqual(400);
        expect(mockNetFetch).not.toHaveBeenCalled();
      });

      it('blocks traversal with valid extension to disguise intent', () => {
        // Even though the file has .js extension, the resolved path is outside plugins dir
        // Note: because mockExistsSync defaults to false, this may return 403 (path check)
        // or 404 (file missing) depending on whether path resolves outside the dir.
        // Either way, net.fetch must NOT be called.
        const response = handler({
          url: 'sas-plugin://plugin/../../outside/malicious.js',
        }) as Response;
        expect(response.status).toBeGreaterThanOrEqual(400);
        expect(mockNetFetch).not.toHaveBeenCalled();
      });
    });

    // ─── Extension whitelist security ─────────────────────────────────
    describe('security: extension whitelist', () => {
      it('blocks .exe files', () => {
        const response = handler({ url: 'sas-plugin://test-plugin/malware.exe' }) as Response;
        expect(response.status).toBe(403);
        expect(mockNetFetch).not.toHaveBeenCalled();
      });

      it('blocks .sh files', () => {
        const response = handler({ url: 'sas-plugin://test-plugin/evil.sh' }) as Response;
        expect(response.status).toBe(403);
        expect(mockNetFetch).not.toHaveBeenCalled();
      });

      it('blocks .node native modules', () => {
        const response = handler({ url: 'sas-plugin://test-plugin/binding.node' }) as Response;
        expect(response.status).toBe(403);
        expect(mockNetFetch).not.toHaveBeenCalled();
      });

      it('blocks .ts files (only .js bundles allowed)', () => {
        const response = handler({ url: 'sas-plugin://test-plugin/src/index.ts' }) as Response;
        expect(response.status).toBe(403);
        expect(mockNetFetch).not.toHaveBeenCalled();
      });

      it('blocks .html files', () => {
        const response = handler({ url: 'sas-plugin://test-plugin/index.html' }) as Response;
        expect(response.status).toBe(403);
        expect(mockNetFetch).not.toHaveBeenCalled();
      });

      it('blocks files with no extension (e.g. Makefile)', () => {
        const response = handler({ url: 'sas-plugin://test-plugin/Makefile' }) as Response;
        expect(response.status).toBe(403);
        expect(mockNetFetch).not.toHaveBeenCalled();
      });

      it('allows .js files', () => {
        mockExistsSync.mockReturnValue(true);
        mockNetFetch.mockReturnValue({ status: 200 });

        handler({ url: 'sas-plugin://test-plugin/dist/ui.bundle.js' });
        expect(mockNetFetch).toHaveBeenCalled();
      });

      it('allows .css files', () => {
        mockExistsSync.mockReturnValue(true);
        mockNetFetch.mockReturnValue({ status: 200 });

        handler({ url: 'sas-plugin://test-plugin/dist/styles.css' });
        expect(mockNetFetch).toHaveBeenCalled();
      });

      it('allows .svg files', () => {
        mockExistsSync.mockReturnValue(true);
        mockNetFetch.mockReturnValue({ status: 200 });

        handler({ url: 'sas-plugin://test-plugin/icon.svg' });
        expect(mockNetFetch).toHaveBeenCalled();
      });

      it('allows .png files', () => {
        mockExistsSync.mockReturnValue(true);
        mockNetFetch.mockReturnValue({ status: 200 });

        handler({ url: 'sas-plugin://test-plugin/image.png' });
        expect(mockNetFetch).toHaveBeenCalled();
      });

      it('allows .json files', () => {
        mockExistsSync.mockReturnValue(true);
        mockNetFetch.mockReturnValue({ status: 200 });

        handler({ url: 'sas-plugin://test-plugin/plugin.json' });
        expect(mockNetFetch).toHaveBeenCalled();
      });

      it('allows .woff2 font files', () => {
        mockExistsSync.mockReturnValue(true);
        mockNetFetch.mockReturnValue({ status: 200 });

        handler({ url: 'sas-plugin://test-plugin/font.woff2' });
        expect(mockNetFetch).toHaveBeenCalled();
      });

      it('allows .woff font files', () => {
        mockExistsSync.mockReturnValue(true);
        mockNetFetch.mockReturnValue({ status: 200 });

        handler({ url: 'sas-plugin://test-plugin/font.woff' });
        expect(mockNetFetch).toHaveBeenCalled();
      });

      it('allows .jpg files', () => {
        mockExistsSync.mockReturnValue(true);
        mockNetFetch.mockReturnValue({ status: 200 });

        handler({ url: 'sas-plugin://test-plugin/photo.jpg' });
        expect(mockNetFetch).toHaveBeenCalled();
      });

      it('allows .webp files', () => {
        mockExistsSync.mockReturnValue(true);
        mockNetFetch.mockReturnValue({ status: 200 });

        handler({ url: 'sas-plugin://test-plugin/image.webp' });
        expect(mockNetFetch).toHaveBeenCalled();
      });
    });

    // ─── Symlink escape security ──────────────────────────────────────
    describe('security: symlink escape', () => {
      it('blocks symlinks that resolve outside plugins directory', () => {
        mockExistsSync.mockReturnValue(true);
        // Symlink resolves to /etc/shadow — outside plugins dir
        mockRealpathSync.mockReturnValue('/etc/shadow');

        const response = handler({
          url: 'sas-plugin://test-plugin/dist/ui.bundle.js',
        }) as Response;
        expect(response.status).toBe(403);
        expect(mockNetFetch).not.toHaveBeenCalled();
      });

      it('allows symlinks that resolve inside plugins directory', () => {
        mockExistsSync.mockReturnValue(true);
        // Built with path.resolve so it stays inside path.resolve(pluginsDir)
        // on every platform (win32 resolution adds a drive letter + backslashes).
        mockRealpathSync.mockReturnValue(path.resolve(MOCK_PLUGINS_DIR, 'test-plugin', 'dist', 'real.js'));
        mockNetFetch.mockReturnValue({ status: 200 });

        handler({ url: 'sas-plugin://test-plugin/dist/link.js' });
        expect(mockNetFetch).toHaveBeenCalled();
      });

      it('returns 404 when realpathSync throws (broken symlink)', () => {
        // First existsSync call returns true (file "exists" as symlink entry),
        // but realpathSync throws because the symlink target is gone
        mockExistsSync.mockReturnValue(true);
        mockRealpathSync.mockImplementation(() => {
          throw new Error('ENOENT: no such file or directory');
        });

        const response = handler({
          url: 'sas-plugin://test-plugin/dist/broken-link.js',
        }) as Response;
        expect(response.status).toBe(404);
        expect(mockNetFetch).not.toHaveBeenCalled();
      });
    });

    // ─── Missing files ────────────────────────────────────────────────
    describe('missing files', () => {
      it('returns 404 for non-existent file with valid extension', () => {
        mockExistsSync.mockReturnValue(false);

        const response = handler({
          url: 'sas-plugin://test-plugin/dist/missing.js',
        }) as Response;
        expect(response.status).toBe(404);
        expect(mockNetFetch).not.toHaveBeenCalled();
      });
    });

    // ─── File size limit ──────────────────────────────────────────────
    describe('file size limit', () => {
      it('returns 413 for files over 10MB', () => {
        mockExistsSync.mockReturnValue(true);
        mockStatSync.mockReturnValue({ size: 11 * 1024 * 1024 });

        const response = handler({
          url: 'sas-plugin://test-plugin/dist/huge-bundle.js',
        }) as Response;
        expect(response.status).toBe(413);
        expect(mockNetFetch).not.toHaveBeenCalled();
      });

      it('serves files exactly at 10MB', () => {
        mockExistsSync.mockReturnValue(true);
        mockStatSync.mockReturnValue({ size: 10 * 1024 * 1024 });
        mockNetFetch.mockReturnValue({ status: 200 });

        handler({ url: 'sas-plugin://test-plugin/dist/big-bundle.js' });
        expect(mockNetFetch).toHaveBeenCalled();
      });

      it('serves small files', () => {
        mockExistsSync.mockReturnValue(true);
        mockStatSync.mockReturnValue({ size: 256 });
        mockNetFetch.mockReturnValue({ status: 200 });

        handler({ url: 'sas-plugin://test-plugin/dist/tiny.js' });
        expect(mockNetFetch).toHaveBeenCalled();
      });
    });

    // ─── Serving valid files ──────────────────────────────────────────
    describe('serving valid files', () => {
      it('calls net.fetch with file:// URL for the resolved path', () => {
        mockExistsSync.mockReturnValue(true);
        mockNetFetch.mockReturnValue({ status: 200 });

        handler({ url: 'sas-plugin://test-plugin/dist/ui.bundle.js' });

        expect(mockNetFetch).toHaveBeenCalledTimes(1);
        const fetchUrl = mockNetFetch.mock.calls[0][0] as string;
        expect(fetchUrl).toMatch(/^file:\/\//);
        expect(fetchUrl).toContain('ui.bundle.js');
      });

      it('returns the value from net.fetch', () => {
        mockExistsSync.mockReturnValue(true);
        const fakeResponse = { status: 200, body: 'content' };
        mockNetFetch.mockReturnValue(fakeResponse);

        const result = handler({ url: 'sas-plugin://test-plugin/dist/ui.bundle.js' });
        expect(result).toBe(fakeResponse);
      });
    });

    // ─── URL decoding ─────────────────────────────────────────────────
    describe('URL decoding', () => {
      it('decodes percent-encoded characters into the served file path', () => {
        mockExistsSync.mockReturnValue(true);
        mockNetFetch.mockReturnValue({ status: 200 });

        handler({ url: 'sas-plugin://test-plugin/dist/my%20bundle.js' });

        // The file URL handed to net.fetch is properly re-encoded
        // (pathToFileUrl), so assert on the DECODED form: the request's
        // %20 must land in the filesystem path as a real space, exactly once
        // (no double-decode, no double-encode).
        const fetchUrl = mockNetFetch.mock.calls[0][0] as string;
        expect(fetchUrl).toContain('my%20bundle.js');
        expect(decodeURIComponent(fetchUrl)).toContain('my bundle.js');
      });

      it('never leaks the path into the URL host slot (win32 drive-letter regression)', () => {
        mockExistsSync.mockReturnValue(true);
        mockNetFetch.mockReturnValue({ status: 200 });

        handler({ url: 'sas-plugin://test-plugin/dist/ui.bundle.js' });

        // `file://${p}` on Windows put `C:` in the host slot, 404ing every
        // plugin asset. Whatever platform the test runs on, the URL must
        // parse with an empty host.
        const fetchUrl = mockNetFetch.mock.calls[0][0] as string;
        expect(new URL(fetchUrl).hostname).toBe('');
      });
    });

    // ─── Scoped plugin IDs ───────────────────────────────────────────
    describe('scoped plugin IDs', () => {
      it('handles @scope/name plugin ID pattern', () => {
        mockExistsSync.mockReturnValue(true);
        mockNetFetch.mockReturnValue({ status: 200 });

        // URL: sas-plugin://@myorg/cool-plugin/dist/ui.bundle.js
        // URL parsing: hostname='myorg', pathname='/cool-plugin/dist/ui.bundle.js'
        // Resolved file: {pluginsDir}/cool-plugin/dist/ui.bundle.js
        handler({ url: 'sas-plugin://@myorg/cool-plugin/dist/ui.bundle.js' });

        expect(mockNetFetch).toHaveBeenCalledTimes(1);
        const fetchUrl = mockNetFetch.mock.calls[0][0] as string;
        expect(fetchUrl).toContain('cool-plugin');
        expect(fetchUrl).toContain('ui.bundle.js');
      });

      it('handles simple non-scoped plugin ID', () => {
        mockExistsSync.mockReturnValue(true);
        mockNetFetch.mockReturnValue({ status: 200 });

        // In a URL like sas-plugin://simple-plugin/dist/ui.bundle.js,
        // the host is "simple-plugin" and pathname is "/dist/ui.bundle.js".
        // The handler uses url.pathname, so the file path becomes
        // {pluginsDir}/dist/ui.bundle.js (the plugin name is in the hostname).
        handler({ url: 'sas-plugin://simple-plugin/dist/ui.bundle.js' });

        expect(mockNetFetch).toHaveBeenCalledTimes(1);
        const fetchUrl = mockNetFetch.mock.calls[0][0] as string;
        expect(fetchUrl).toContain('ui.bundle.js');
      });
    });

    // ─── Error handling ───────────────────────────────────────────────
    describe('error handling', () => {
      it('returns 500 when an unexpected error occurs', () => {
        // Make existsSync throw after the extension check passes
        mockExistsSync.mockImplementation(() => {
          throw new Error('Unexpected disk error');
        });

        const response = handler({
          url: 'sas-plugin://test-plugin/dist/file.js',
        }) as Response;
        expect(response.status).toBe(500);
      });
    });
  });
});
