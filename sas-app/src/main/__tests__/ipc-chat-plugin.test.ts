/**
 * Tests for the chat plugin's IPC bridge (`ipc-chat-plugin.ts`).
 *
 * These are Ring-2 host-contract tests: the chat plugin itself is mocked,
 * but the IPC handler shape, dispatch path, and event-forwarding behavior
 * all run for real. If the renderer↔main contract drifts (channel name,
 * event payload shape, etc.), these fail before the user sees a broken
 * chat panel.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

// ── Captured IPC handlers ────────────────────────────────────────────────

const ipcHandlers: Record<string, (...args: unknown[]) => Promise<unknown>> = {};

jest.mock('electron', () => ({
  ipcMain: {
    handle: jest
      .fn()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .mockImplementation((...args: any[]) => {
        ipcHandlers[args[0] as string] = args[1] as (
          ...a: unknown[]
        ) => Promise<unknown>;
      }),
  },
}));

// ── Mock plugin registry ─────────────────────────────────────────────────

interface MockChatPlugin {
  chat: MockFn;
}

interface MockSynthHost {
  onComposeProgress: MockFn;
  /** The most-recent listener handed to onComposeProgress; tests fire events through this. */
  emitComposeProgress: (evt: unknown) => void;
  /** Spy on the unsubscribe call so tests can assert no listener leaks. */
  unsubscribe: MockFn;
}

let mockChatPlugin: MockChatPlugin | null = null;
let mockSynthHost: MockSynthHost | null = null;

function installSynthHost(): MockSynthHost {
  let captured: ((evt: unknown) => void) | null = null;
  const unsubscribe = jest.fn() as MockFn;
  const host: MockSynthHost = {
    onComposeProgress: (jest.fn() as MockFn).mockImplementation(
      (listener: unknown) => {
        captured = listener as (evt: unknown) => void;
        return unsubscribe;
      },
    ),
    emitComposeProgress: (evt: unknown) => {
      if (!captured) {
        throw new Error('onComposeProgress was never called — no listener captured');
      }
      captured(evt);
    },
    unsubscribe,
  };
  mockSynthHost = host;
  return host;
}

const mockRegistryGet = (jest.fn() as MockFn).mockImplementation((id: unknown) => {
  if (id === '@signalsandsorcery/chat-panel') {
    return mockChatPlugin ? { plugin: mockChatPlugin } : undefined;
  }
  if (id === '@signalsandsorcery/synth-generator') {
    return mockSynthHost ? { host: mockSynthHost } : undefined;
  }
  return undefined;
});

jest.mock('../services/plugin-registry', () => ({
  PluginRegistry: {
    getInstance: jest.fn().mockReturnValue({
      get: (...args: unknown[]) => mockRegistryGet(...args),
    }),
  },
}));

import {
  registerChatPluginIpc,
  awaitClarification,
  cancelPendingClarification,
} from '../ipc-chat-plugin';

// ── Helpers ──────────────────────────────────────────────────────────────

const SEND_CHANNEL = 'chat-plugin:send-message';
const EVENT_CHANNEL = 'chat-plugin:event';
const CLARIFICATION_CHANNEL = 'chat-plugin:clarification-response';

function makeMainWindow(): { webContents: { send: MockFn } } {
  return { webContents: { send: jest.fn() as MockFn } };
}

async function invokeSend(message: unknown): Promise<unknown> {
  // The IPC handler ignores its `event` arg in our implementation; pass {}.
  return ipcHandlers[SEND_CHANNEL]({}, message);
}

// ── Tests ────────────────────────────────────────────────────────────────

describe('registerChatPluginIpc', () => {
  beforeEach(() => {
    for (const key of Object.keys(ipcHandlers)) delete ipcHandlers[key];
    mockChatPlugin = null;
    mockSynthHost = null;
    mockRegistryGet.mockClear();
  });

  it('registers the send-message channel', () => {
    registerChatPluginIpc(() => null);
    expect(ipcHandlers[SEND_CHANNEL]).toBeDefined();
    expect(typeof ipcHandlers[SEND_CHANNEL]).toBe('function');
  });

  it('rejects empty / non-string messages without touching the registry', async () => {
    registerChatPluginIpc(() => null);

    await expect(invokeSend('')).rejects.toThrow(/non-empty string/);
    await expect(invokeSend(undefined)).rejects.toThrow(/non-empty string/);
    await expect(invokeSend(123)).rejects.toThrow(/non-empty string/);

    // Registry is consulted only after the input is validated.
    expect(mockRegistryGet).not.toHaveBeenCalled();
  });

  it('throws a clear error when the chat plugin is not registered', async () => {
    registerChatPluginIpc(() => null);
    mockChatPlugin = null;

    await expect(invokeSend('hello')).rejects.toThrow(
      /Chat plugin .*is not active/
    );
  });

  it('dispatches to ChatPanelPlugin.chat() with the given message', async () => {
    const window = makeMainWindow();
    registerChatPluginIpc(() => window as unknown as Electron.BrowserWindow);

    const fakeResponse = {
      text: 'ok',
      events: [],
      iterations: 1,
      iterationLimitHit: false,
    };
    mockChatPlugin = {
      chat: (jest.fn() as MockFn).mockResolvedValue(fakeResponse),
    };

    const result = await invokeSend('do the thing');

    expect(mockChatPlugin.chat).toHaveBeenCalledTimes(1);
    const [params, onEvent] = mockChatPlugin.chat.mock.calls[0];
    expect(params).toEqual({ message: 'do the thing' });
    expect(typeof onEvent).toBe('function');
    expect(result).toEqual(fakeResponse);
  });

  it('forwards streaming events to the renderer on the event channel', async () => {
    const window = makeMainWindow();
    registerChatPluginIpc(() => window as unknown as Electron.BrowserWindow);

    // Capture the onEvent callback the IPC handler hands to the plugin and
    // simulate the plugin emitting events while the chat() call is in flight.
    let capturedOnEvent: ((event: unknown) => void) | null = null;
    mockChatPlugin = {
      chat: (jest.fn() as MockFn).mockImplementation(
        async (_params: unknown, onEvent: (event: unknown) => void) => {
          capturedOnEvent = onEvent;
          // Simulate a tool call → done → final_text sequence
          onEvent({ type: 'tool_call_start', iteration: 1, callId: 'c1' });
          onEvent({ type: 'tool_call_done', iteration: 1, callId: 'c1' });
          onEvent({ type: 'final_text', iterations: 1, text: 'done' });
          return { text: 'done', events: [], iterations: 1, iterationLimitHit: false };
        }
      ),
    };

    await invokeSend('list tracks');

    expect(capturedOnEvent).not.toBeNull();
    // Three events forwarded over the dedicated channel
    expect(window.webContents.send).toHaveBeenCalledTimes(3);
    expect(window.webContents.send.mock.calls[0]).toEqual([
      EVENT_CHANNEL,
      expect.objectContaining({ type: 'tool_call_start' }),
    ]);
    expect(window.webContents.send.mock.calls[2]).toEqual([
      EVENT_CHANNEL,
      expect.objectContaining({ type: 'final_text', text: 'done' }),
    ]);
  });

  it('tolerates a destroyed window without breaking the loop', async () => {
    // getMainWindow() returns null after the window is closed mid-loop.
    registerChatPluginIpc(() => null);

    mockChatPlugin = {
      chat: (jest.fn() as MockFn).mockImplementation(
        async (_params: unknown, onEvent: (event: unknown) => void) => {
          onEvent({ type: 'final_text', iterations: 1, text: 'still completed' });
          return {
            text: 'still completed',
            events: [],
            iterations: 1,
            iterationLimitHit: false,
          };
        }
      ),
    };

    // Should not throw even though there's no window to send events to.
    const result = await invokeSend('anything');
    expect(result).toEqual(
      expect.objectContaining({ text: 'still completed' })
    );
  });

  it('tolerates webContents.send throwing (renderer crashed)', async () => {
    // Window exists but its webContents.send throws — simulating a crashed
    // renderer or destroyed webContents reference.
    const window = {
      webContents: {
        send: jest.fn().mockImplementation(() => {
          throw new Error('webContents destroyed');
        }) as MockFn,
      },
    };
    registerChatPluginIpc(() => window as unknown as Electron.BrowserWindow);

    mockChatPlugin = {
      chat: (jest.fn() as MockFn).mockImplementation(
        async (_params: unknown, onEvent: (event: unknown) => void) => {
          // Each event will trigger the throw — the handler should swallow it
          onEvent({ type: 'final_text', iterations: 1, text: 'ok' });
          return { text: 'ok', events: [], iterations: 1, iterationLimitHit: false };
        }
      ),
    };

    const result = await invokeSend('hi');
    expect(result).toEqual(expect.objectContaining({ text: 'ok' }));
  });

  describe('workflow_progress bridge (compose_scene → chat panel)', () => {
    /**
     * Drive a synthetic compose_scene tool call and assert the bridge
     * translates the synth-generator's composeProgress events into
     * `workflow_progress` AgentLoopEvents tagged with the active call id.
     */
    it('translates composeProgress placeholders into workflow_progress events', async () => {
      const window = makeMainWindow();
      const synth = installSynthHost();
      registerChatPluginIpc(() => window as unknown as Electron.BrowserWindow);

      mockChatPlugin = {
        chat: (jest.fn() as MockFn).mockImplementation(
          async (_params: unknown, onEvent: (event: unknown) => void) => {
            onEvent({
              type: 'tool_call_start',
              iteration: 1,
              callId: 'compose-1',
              toolName: 'compose_scene',
              toolArgs: { description: 'funky beat' },
            });
            // Fire two synthetic compose progress events while the loop is
            // running — first all planned, then one running.
            synth.emitComposeProgress({
              phase: 'generating',
              placeholders: [
                {
                  id: 't1',
                  planIndex: 0,
                  role: 'bass',
                  description: 'bass groove',
                  status: 'planned',
                },
                {
                  id: 't2',
                  planIndex: 1,
                  role: 'drums',
                  description: 'drum pattern',
                  status: 'planned',
                },
              ],
            });
            synth.emitComposeProgress({
              phase: 'generating',
              placeholders: [
                {
                  id: 't1',
                  planIndex: 0,
                  role: 'bass',
                  description: 'bass groove',
                  status: 'creating',
                },
                {
                  id: 't2',
                  planIndex: 1,
                  role: 'drums',
                  description: 'drum pattern',
                  status: 'planned',
                },
              ],
            });
            onEvent({
              type: 'tool_call_done',
              iteration: 1,
              callId: 'compose-1',
              toolName: 'compose_scene',
              toolArgs: { description: 'funky beat' },
              result: { success: true, exitCode: 0, stdout: 'ok', stderr: '' },
            });
            onEvent({ type: 'final_text', iterations: 1, text: 'done' });
            return { text: 'done', events: [], iterations: 1, iterationLimitHit: false };
          },
        ),
      };

      await invokeSend('create a funky beat');

      const calls = window.webContents.send.mock.calls;
      const workflowEvents = calls
        .filter((c) => (c[1] as { type?: string }).type === 'workflow_progress')
        .map((c) => c[1] as Record<string, unknown>);

      expect(workflowEvents).toHaveLength(2);
      expect(workflowEvents[0]).toEqual({
        type: 'workflow_progress',
        callId: 'compose-1',
        label: 'Generating MIDI (2 tracks)',
        items: [
          { name: 'bass groove', status: 'planned', error: undefined },
          { name: 'drum pattern', status: 'planned', error: undefined },
        ],
      });
      expect(workflowEvents[1]).toEqual({
        type: 'workflow_progress',
        callId: 'compose-1',
        label: 'Generating MIDI (2 tracks)',
        items: [
          { name: 'bass groove', status: 'running', error: undefined },
          { name: 'drum pattern', status: 'planned', error: undefined },
        ],
      });

      // Listener must be torn down in the finally block — no listener leak.
      expect(synth.unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('drops composeProgress events that arrive before any compose_scene call', async () => {
      const window = makeMainWindow();
      const synth = installSynthHost();
      registerChatPluginIpc(() => window as unknown as Electron.BrowserWindow);

      mockChatPlugin = {
        chat: (jest.fn() as MockFn).mockImplementation(
          async (_params: unknown, onEvent: (event: unknown) => void) => {
            // No tool_call_start fired — synthetic progress should be ignored.
            synth.emitComposeProgress({
              phase: 'generating',
              placeholders: [
                {
                  id: 't1',
                  planIndex: 0,
                  role: 'bass',
                  description: 'orphan',
                  status: 'creating',
                },
              ],
            });
            onEvent({ type: 'final_text', iterations: 0, text: 'ok' });
            return { text: 'ok', events: [], iterations: 0, iterationLimitHit: false };
          },
        ),
      };

      await invokeSend('hi');

      const workflowEvents = window.webContents.send.mock.calls.filter(
        (c) => (c[1] as { type?: string }).type === 'workflow_progress',
      );
      expect(workflowEvents).toHaveLength(0);
      expect(synth.unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('drops non-generating compose phases (planning / complete / error)', async () => {
      const window = makeMainWindow();
      const synth = installSynthHost();
      registerChatPluginIpc(() => window as unknown as Electron.BrowserWindow);

      mockChatPlugin = {
        chat: (jest.fn() as MockFn).mockImplementation(
          async (_params: unknown, onEvent: (event: unknown) => void) => {
            onEvent({
              type: 'tool_call_start',
              iteration: 1,
              callId: 'compose-2',
              toolName: 'compose_scene',
              toolArgs: {},
            });
            synth.emitComposeProgress({ phase: 'planning' });
            synth.emitComposeProgress({ phase: 'complete' });
            synth.emitComposeProgress({ phase: 'error', error: 'boom' });
            onEvent({
              type: 'tool_call_done',
              iteration: 1,
              callId: 'compose-2',
              toolName: 'compose_scene',
              toolArgs: {},
              result: { success: true, exitCode: 0, stdout: '', stderr: '' },
            });
            onEvent({ type: 'final_text', iterations: 1, text: 'ok' });
            return { text: 'ok', events: [], iterations: 1, iterationLimitHit: false };
          },
        ),
      };

      await invokeSend('do compose');

      const workflowEvents = window.webContents.send.mock.calls.filter(
        (c) => (c[1] as { type?: string }).type === 'workflow_progress',
      );
      expect(workflowEvents).toHaveLength(0);
    });

    it('clears activeComposeCallId when compose_scene\'s tool_call_done fires', async () => {
      const window = makeMainWindow();
      const synth = installSynthHost();
      registerChatPluginIpc(() => window as unknown as Electron.BrowserWindow);

      mockChatPlugin = {
        chat: (jest.fn() as MockFn).mockImplementation(
          async (_params: unknown, onEvent: (event: unknown) => void) => {
            onEvent({
              type: 'tool_call_start',
              iteration: 1,
              callId: 'compose-3',
              toolName: 'compose_scene',
              toolArgs: {},
            });
            onEvent({
              type: 'tool_call_done',
              iteration: 1,
              callId: 'compose-3',
              toolName: 'compose_scene',
              toolArgs: {},
              result: { success: true, exitCode: 0, stdout: '', stderr: '' },
            });
            // After done, late progress events must not be forwarded.
            synth.emitComposeProgress({
              phase: 'generating',
              placeholders: [
                {
                  id: 't1',
                  planIndex: 0,
                  role: 'bass',
                  description: 'late',
                  status: 'creating',
                },
              ],
            });
            onEvent({ type: 'final_text', iterations: 1, text: 'ok' });
            return { text: 'ok', events: [], iterations: 1, iterationLimitHit: false };
          },
        ),
      };

      await invokeSend('compose');

      const workflowEvents = window.webContents.send.mock.calls.filter(
        (c) => (c[1] as { type?: string }).type === 'workflow_progress',
      );
      expect(workflowEvents).toHaveLength(0);
    });

    it('degrades gracefully when the synth-generator plugin is not registered', async () => {
      const window = makeMainWindow();
      // No installSynthHost() — synth lookup returns undefined.
      registerChatPluginIpc(() => window as unknown as Electron.BrowserWindow);

      mockChatPlugin = {
        chat: (jest.fn() as MockFn).mockImplementation(
          async (_params: unknown, onEvent: (event: unknown) => void) => {
            onEvent({
              type: 'tool_call_start',
              iteration: 1,
              callId: 'compose-4',
              toolName: 'compose_scene',
              toolArgs: {},
            });
            onEvent({ type: 'final_text', iterations: 1, text: 'ok' });
            return { text: 'ok', events: [], iterations: 1, iterationLimitHit: false };
          },
        ),
      };

      // Must not throw, must not forward any workflow_progress events.
      await expect(invokeSend('compose')).resolves.toBeDefined();
      const workflowEvents = window.webContents.send.mock.calls.filter(
        (c) => (c[1] as { type?: string }).type === 'workflow_progress',
      );
      expect(workflowEvents).toHaveLength(0);
    });

    it('falls back to role when placeholder description is empty', async () => {
      const window = makeMainWindow();
      const synth = installSynthHost();
      registerChatPluginIpc(() => window as unknown as Electron.BrowserWindow);

      mockChatPlugin = {
        chat: (jest.fn() as MockFn).mockImplementation(
          async (_params: unknown, onEvent: (event: unknown) => void) => {
            onEvent({
              type: 'tool_call_start',
              iteration: 1,
              callId: 'compose-5',
              toolName: 'compose_scene',
              toolArgs: {},
            });
            synth.emitComposeProgress({
              phase: 'generating',
              placeholders: [
                {
                  id: 't1',
                  planIndex: 0,
                  role: 'bass',
                  description: '',
                  status: 'creating',
                },
              ],
            });
            onEvent({
              type: 'tool_call_done',
              iteration: 1,
              callId: 'compose-5',
              toolName: 'compose_scene',
              toolArgs: {},
              result: { success: true, exitCode: 0, stdout: '', stderr: '' },
            });
            onEvent({ type: 'final_text', iterations: 1, text: 'ok' });
            return { text: 'ok', events: [], iterations: 1, iterationLimitHit: false };
          },
        ),
      };

      await invokeSend('compose');

      const workflowEvents = window.webContents.send.mock.calls
        .filter((c) => (c[1] as { type?: string }).type === 'workflow_progress')
        .map((c) => c[1] as { items: Array<{ name: string }> });
      expect(workflowEvents).toHaveLength(1);
      expect(workflowEvents[0].items[0].name).toBe('bass');
    });
  });

  describe('workflow_progress bridge (generic workflow-progress-bus)', () => {
    /**
     * Any tool — not just compose_scene — can emit on the generic
     * workflow-progress-bus. The bridge tags those events with the
     * currently-active tool_call's callId so the chat panel inlines them
     * under the right ⚡ row. This test covers the wiring without exercising
     * a real sample-scan tool.
     */
    it('forwards bus events tagged with the active tool callId', async () => {
      // Import the bus directly — it's a singleton module-level EventEmitter,
      // not gated behind the plugin registry.
      const {
        emitWorkflowProgress,
        _resetWorkflowProgressListenersForTests,
      } = await import('../services/workflow-progress-bus');
      _resetWorkflowProgressListenersForTests();

      const window = makeMainWindow();
      registerChatPluginIpc(() => window as unknown as Electron.BrowserWindow);

      mockChatPlugin = {
        chat: (jest.fn() as MockFn).mockImplementation(
          async (_params: unknown, onEvent: (event: unknown) => void) => {
            onEvent({
              type: 'tool_call_start',
              iteration: 1,
              callId: 'scan-1',
              toolName: 'scan_audio_directory',
              toolArgs: { rootPath: '~/Music' },
            });
            // Tool fans out and emits per-item progress on the bus.
            emitWorkflowProgress({
              workflowId: 'scan_audio_directory:abc',
              label: 'Scanning 2 files',
              items: [
                { name: 'a.wav', status: 'running' },
                { name: 'b.wav', status: 'planned' },
              ],
            });
            emitWorkflowProgress({
              workflowId: 'scan_audio_directory:abc',
              label: 'Scanning 2 files',
              items: [
                { name: 'a.wav', status: 'completed' },
                { name: 'b.wav', status: 'running' },
              ],
            });
            onEvent({
              type: 'tool_call_done',
              iteration: 1,
              callId: 'scan-1',
              toolName: 'scan_audio_directory',
              toolArgs: { rootPath: '~/Music' },
              result: { success: true, exitCode: 0, stdout: 'ok', stderr: '' },
            });
            onEvent({ type: 'final_text', iterations: 1, text: 'done' });
            return { text: 'done', events: [], iterations: 1, iterationLimitHit: false };
          },
        ),
      };

      await invokeSend('scan ~/Music');

      const workflowEvents = window.webContents.send.mock.calls
        .filter((c) => (c[1] as { type?: string }).type === 'workflow_progress')
        .map((c) => c[1] as Record<string, unknown>);

      expect(workflowEvents).toHaveLength(2);
      expect(workflowEvents[0]).toEqual({
        type: 'workflow_progress',
        callId: 'scan-1',
        label: 'Scanning 2 files',
        items: [
          { name: 'a.wav', status: 'running' },
          { name: 'b.wav', status: 'planned' },
        ],
      });
      expect(workflowEvents[1].callId).toBe('scan-1');
    });

    it('drops bus events that arrive before any tool_call_start', async () => {
      const {
        emitWorkflowProgress,
        _resetWorkflowProgressListenersForTests,
      } = await import('../services/workflow-progress-bus');
      _resetWorkflowProgressListenersForTests();

      const window = makeMainWindow();
      registerChatPluginIpc(() => window as unknown as Electron.BrowserWindow);

      mockChatPlugin = {
        chat: (jest.fn() as MockFn).mockImplementation(
          async (_params: unknown, onEvent: (event: unknown) => void) => {
            // No tool_call_start yet — bus event should be ignored.
            emitWorkflowProgress({
              workflowId: 'orphan',
              items: [{ name: 'x', status: 'running' }],
            });
            onEvent({ type: 'final_text', iterations: 0, text: 'ok' });
            return { text: 'ok', events: [], iterations: 0, iterationLimitHit: false };
          },
        ),
      };

      await invokeSend('hello');

      const workflowEvents = window.webContents.send.mock.calls.filter(
        (c) => (c[1] as { type?: string }).type === 'workflow_progress',
      );
      expect(workflowEvents).toHaveLength(0);
    });

    it('unsubscribes from the bus in the finally block', async () => {
      const {
        emitWorkflowProgress,
        _resetWorkflowProgressListenersForTests,
      } = await import('../services/workflow-progress-bus');
      _resetWorkflowProgressListenersForTests();

      const window = makeMainWindow();
      registerChatPluginIpc(() => window as unknown as Electron.BrowserWindow);

      mockChatPlugin = {
        chat: (jest.fn() as MockFn).mockImplementation(
          async (_params: unknown, onEvent: (event: unknown) => void) => {
            onEvent({ type: 'final_text', iterations: 0, text: 'ok' });
            return { text: 'ok', events: [], iterations: 0, iterationLimitHit: false };
          },
        ),
      };

      await invokeSend('quick turn');

      // Post-turn: bus event must NOT fire any send (no active subscription).
      const beforeCallCount = window.webContents.send.mock.calls.length;
      emitWorkflowProgress({
        workflowId: 'late',
        items: [{ name: 'late', status: 'running' }],
      });
      const afterCallCount = window.webContents.send.mock.calls.length;
      expect(afterCallCount).toBe(beforeCallCount);
    });
  });

  describe('clarification round-trip', () => {
    beforeEach(() => {
      // Clear any leftover pending slot from prior tests in this file.
      cancelPendingClarification('test reset');
    });

    async function invokeClarification(response: unknown): Promise<unknown> {
      return ipcHandlers[CLARIFICATION_CHANNEL]({}, response);
    }

    it('registers the clarification-response channel', () => {
      registerChatPluginIpc(() => null);
      expect(ipcHandlers[CLARIFICATION_CHANNEL]).toBeDefined();
      expect(typeof ipcHandlers[CLARIFICATION_CHANNEL]).toBe('function');
    });

    it('rejects non-string response payloads', async () => {
      registerChatPluginIpc(() => null);
      await expect(invokeClarification(undefined)).rejects.toThrow(/string/);
      await expect(invokeClarification(123)).rejects.toThrow(/string/);
    });

    it('resolves the awaitClarification Promise with the renderer response', async () => {
      registerChatPluginIpc(() => null);

      // Kick off awaitClarification — it stays pending until the
      // clarification IPC fires.
      const pending = awaitClarification('which bass?', ['track 2', 'track 5']);

      // Simulate the renderer shipping back the user's choice.
      const ack = await invokeClarification('track 2');
      expect(ack).toEqual({ success: true });

      // The original Promise resolves with the same string.
      await expect(pending).resolves.toBe('track 2');
    });

    it('returns {success:false} when the clarification arrives after the loop already moved on', async () => {
      registerChatPluginIpc(() => null);
      // No pending awaitClarification — the renderer is racing.
      const ack = await invokeClarification('late delivery');
      expect(ack).toEqual({ success: false });
    });

    it('rejects awaitClarification when cancelPendingClarification is called', async () => {
      registerChatPluginIpc(() => null);
      const pending = awaitClarification('stuck?');
      cancelPendingClarification('panel closed');
      await expect(pending).rejects.toThrow(/panel closed/);
    });

    it('refuses concurrent awaitClarification calls', async () => {
      registerChatPluginIpc(() => null);
      const first = awaitClarification('first');
      // The chat plugin's loop guards against concurrent calls, but the
      // module-level slot should reject just in case.
      await expect(awaitClarification('second')).rejects.toThrow(
        /already pending/,
      );
      // Resolve the first to keep the test clean.
      await invokeClarification('done');
      await first;
    });

    it('cancels any pending clarification when the chat turn unwinds', async () => {
      const window = makeMainWindow();
      registerChatPluginIpc(() => window as unknown as Electron.BrowserWindow);

      // Plugin under test simulates a chat turn that triggers awaitClarification
      // but the loop unwinds (errors out) before the renderer replies.
      mockChatPlugin = {
        chat: (jest.fn() as MockFn).mockImplementation(async () => {
          // Start a clarification but never get a reply.
          const pending = awaitClarification('hello?');
          // Pretend the loop crashed — throw to simulate.
          // The IPC handler's `finally` block should cancel the pending slot,
          // which causes `pending` to reject. Race so the throw we surface
          // is the original loop crash, not the cancellation error.
          await Promise.race([
            pending,
            Promise.reject(new Error('loop crashed mid-question')),
          ]);
          return { text: '', events: [], iterations: 0, iterationLimitHit: false };
        }),
      };

      await expect(invokeSend('do it')).rejects.toThrow(/loop crashed/);

      // After the chat handler's finally{} ran, a fresh awaitClarification
      // should not see leftover state.
      const next = awaitClarification('next');
      const ack = await invokeClarification('clean');
      expect(ack).toEqual({ success: true });
      await expect(next).resolves.toBe('clean');
    });
  });
});
