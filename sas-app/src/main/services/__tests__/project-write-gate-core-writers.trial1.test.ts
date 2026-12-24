/**
 * @jest-environment node
 *
 * Trial 1 r4 (mgmt review, D-452): no ungated "plugin-internal" writer reaches the music DB while a core project is
 * open. Each guarded channel answers a logged no-op; with no core project its handler runs exactly as registered.
 * A drift guard: every plugin-internal channel of the coverage ledger is either guarded, forks to the core itself,
 * or is listed here as a non-writer (a read, a transport, a pure in-memory step).
 */
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import type { IpcMainInvokeEvent } from 'electron';
import {
  CORE_FORKED_PLUGIN_INTERNAL_CHANNELS,
  CORE_GUARDED_WRITER_CHANNELS,
  installIpcProjectWriteGate,
  shouldGateIpcChannel,
  type IpcHandleRegistrar,
} from '../project-write-gate';
import { EXCLUDED_CHANNELS } from '../../tools/tool-coverage-ledger';
import { setCurrentCoreProject } from '../core-project-state';
import { coreState } from './fixtures/core-s4-fake-core';

type Listener = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
const EVENT = {} as IpcMainInvokeEvent;

/** Reads, transports and in-memory steps: they write no project state. */
const NON_WRITERS = new Set([
  'pluginHost:invoke', // host methods have their own gate (gateHostMethod)
  'pluginHost:subscribe',
  'pluginHost:unsubscribe',
  'pluginHost:stopGeneration', // cuts off a request to the AI service
  'chat-plugin:send-message',
  'chat-plugin:clarification-response',
  'chat-plugin:stop',
  'chat-plugin:get-history',
  'synth-track:invalidate-engine-map',
  'pack:get-sample-root',
]);

function registrar(): { reg: IpcHandleRegistrar; handlers: Map<string, Listener> } {
  const handlers = new Map<string, Listener>();
  const reg: IpcHandleRegistrar = {
    handle(channel: string, listener: Listener): void {
      handlers.set(channel, listener);
    },
  };
  installIpcProjectWriteGate(reg);
  return { reg, handlers };
}

afterEach(() => setCurrentCoreProject(null));

describe('the ungated plugin-internal writers on a core project', () => {
  it('none of them runs its body (the music DB is never touched); each answers a logged no-op', async () => {
    const { reg, handlers } = registrar();
    const db = jest.fn();
    for (const ch of CORE_GUARDED_WRITER_CHANNELS) reg.handle(ch, () => db(ch));
    setCurrentCoreProject(coreState());
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      for (const ch of CORE_GUARDED_WRITER_CHANNELS) {
        await expect(Promise.resolve(handlers.get(ch)?.(EVENT, 'x'))).resolves.toMatchObject({ success: true, skipped: true, coreProject: true });
      }
      expect(db).not.toHaveBeenCalled();
      expect(log.mock.calls.some((c) => String(c[0]).includes('sample-track:load-to-engine is not used on projects made with the new engine'))).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  it('with no core project open each body runs exactly as registered (the legacy engine unchanged)', () => {
    const { reg, handlers } = registrar();
    for (const ch of CORE_GUARDED_WRITER_CHANNELS) reg.handle(ch, () => `ran ${ch}`);
    for (const ch of CORE_GUARDED_WRITER_CHANNELS) expect(handlers.get(ch)?.(EVENT)).toBe(`ran ${ch}`);
  });

  it('drift guard: every plugin-internal channel is guarded, core-forked, or a known non-writer; none is gated', () => {
    const internal = Object.entries(EXCLUDED_CHANNELS)
      .filter(([, v]) => (v as { reason?: string }).reason === 'plugin-internal')
      .map(([k]) => k);
    expect(internal.length).toBeGreaterThan(15); // a sanity floor (#601 removed three uncalled channels: 23 -> 20)
    const unclassified = internal.filter((ch) => !CORE_GUARDED_WRITER_CHANNELS.has(ch) && !CORE_FORKED_PLUGIN_INTERNAL_CHANNELS.has(ch) && !NON_WRITERS.has(ch));
    expect(unclassified).toEqual([]);
    for (const ch of CORE_GUARDED_WRITER_CHANNELS) {
      expect(internal).toContain(ch);
      expect(shouldGateIpcChannel(ch)).toBe(false);
    }
  });
});
