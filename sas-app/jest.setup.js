/**
 * Jest setup file
 * Provides polyfills and global setup needed for tests
 */

// S-246b: no test may touch the user's real data folder (the SQLite driver, fs and child processes are
// guarded; a refusal throws with the culprit's stack). See jest.real-data-guard.js.
require('./jest.real-data-guard');
require('./jest.live-engine-guard');
require('./jest.console');

// JSDOM has one document per suite and lacks the Web Locks API. The actual
// two-page writer and IndexedDB fallback are exercised by Playwright.
if (typeof navigator !== 'undefined' && !navigator.locks) {
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: { request: async (_name, apply) => apply() },
  });
}

// Event-contract strict mode: a tool that declares `emits` but succeeds
// without returning events THROWS in tests (production only warns). See
// ToolRegistry.execute() + tool-event-contract.test.ts.
process.env.SAS_STRICT_EVENT_CONTRACT = '1';

// D-878: store recording ships on; tests run with it off (the opt-out) unless the run names a value. A suite that
// tests the on path sets SAS_STORE_RECORDING=1 itself and restores '0' (never deletes it: unset means on).
if (process.env.SAS_STORE_RECORDING === undefined) process.env.SAS_STORE_RECORDING = '0';

// S-387: the API door's discovery file (~/.signals-and-sorcery/api.json) is never read or written by a test — the
// CLI and the door resolve it through SAS_API_DISCOVERY_FILE, pointed at a path that does not exist.
if (!process.env.SAS_API_DISCOVERY_FILE) {
  process.env.SAS_API_DISCOVERY_FILE = require('path').join(require('os').tmpdir(), 'sas-jest-no-door', 'api.json');
}

// Linux: the discovery files' runtime folder (shared/paths getRuntimeDir) is never the session's real
// $XDG_RUNTIME_DIR in a test (a live app's api.json/mcp.json are there): it points at a temp path.
process.env.XDG_RUNTIME_DIR = require('path').join(require('os').tmpdir(), 'sas-jest-runtime');
// The XDG base folders follow the home a test names (a mocked os.homedir), never the runner's session: GitHub's
// Ubuntu runner, for one, sets XDG_CONFIG_HOME=/home/runner/.config. Tests that need a value pass their own env.
for (const v of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) delete process.env[v];

// S-392: run records (~/.signals-and-sorcery/runs) are never written by a test — the RunRecorder's root is
// SAS_RUNS_DIR, pointed at a temp path (tests that start runs pass their own mkdtemp root). A launcher's consent
// policy never leaks into a test: SAS_HEADLESS_CONSENT is cleared (tests that need it set it themselves).
if (!process.env.SAS_RUNS_DIR) {
  process.env.SAS_RUNS_DIR = require('path').join(require('os').tmpdir(), 'sas-jest-runs');
}
delete process.env.SAS_HEADLESS_CONSENT;

// Polyfill TextEncoder/TextDecoder for undici (used by gateway-client)
// These exist in browsers and Node.js but not in Jest's jsdom environment
const { TextEncoder, TextDecoder } = require('util');
global.TextEncoder = TextEncoder;
global.TextDecoder = TextDecoder;

// Polyfill ReadableStream for undici
// Node.js has this in the 'stream/web' module
const { ReadableStream, TransformStream, WritableStream } = require('stream/web');
global.ReadableStream = ReadableStream;
global.TransformStream = TransformStream;
global.WritableStream = WritableStream;

// Polyfill MessageChannel/MessagePort for undici
// Node.js has this in 'worker_threads' module
const { MessageChannel, MessagePort } = require('worker_threads');
global.MessageChannel = MessageChannel;
global.MessagePort = MessagePort;

// Let React Scheduler use Node's immediate timers rather than keeping a worker port open.
const { setImmediate, clearImmediate } = require('node:timers');
if (typeof globalThis.setImmediate !== 'function') {
  globalThis.setImmediate = setImmediate;
  globalThis.clearImmediate = clearImmediate;
}

// Mock IntersectionObserver for jsdom (used by VerticalSceneNavigator)
// jsdom doesn't implement IntersectionObserver
class MockIntersectionObserver {
  constructor(callback) {
    this.callback = callback;
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}
global.IntersectionObserver = MockIntersectionObserver;
