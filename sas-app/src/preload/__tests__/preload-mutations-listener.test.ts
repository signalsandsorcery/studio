/**
 * @jest-environment node
 *
 * S-222 (D-094): every panel's host subscribes to `mutations:tool-executed`; each subscription used
 * to add its own ipcRenderer listener — 11+ tripped Node's MaxListeners warning on every page load.
 * Now ONE ipcRenderer listener fans out to all subscribers, and goes away with the last of them.
 */
import { EventEmitter } from 'events';

const ipc = new EventEmitter();
let exposed: Record<string, unknown> = {};

jest.mock('electron', () => ({
  ipcRenderer: {
    on: (channel: string, fn: (...args: unknown[]) => void) => ipc.on(channel, fn),
    once: (channel: string, fn: (...args: unknown[]) => void) => ipc.once(channel, fn),
    removeListener: (channel: string, fn: (...args: unknown[]) => void) => ipc.removeListener(channel, fn),
    removeAllListeners: (channel: string) => ipc.removeAllListeners(channel),
    invoke: jest.fn(async () => undefined),
    send: jest.fn(),
    sendSync: jest.fn(),
  },
  contextBridge: {
    exposeInMainWorld: (key: string, api: Record<string, unknown>) => {
      if (key === 'electronAPI') exposed = api;
    },
  },
  webUtils: { getPathForFile: jest.fn() },
}));

type Mutations = { onToolExecuted: (cb: (data: { action: string }) => void) => () => void };

beforeAll(async () => {
  await import('../index');
});

it('one ipcRenderer listener serves every subscriber; it goes away with the last one', () => {
  const mutations = exposed.mutations as Mutations;
  const seen: string[] = [];
  const offs = Array.from({ length: 12 }, (_, i) => mutations.onToolExecuted((d) => seen.push(`${i}:${d.action}`)));
  expect(ipc.listenerCount('mutations:tool-executed')).toBe(1);
  ipc.emit('mutations:tool-executed', {}, { action: 'track_create', result: null, timestamp: 1 });
  expect(seen).toHaveLength(12);
  for (const off of offs.slice(0, 11)) off();
  expect(ipc.listenerCount('mutations:tool-executed')).toBe(1);
  offs[11]();
  expect(ipc.listenerCount('mutations:tool-executed')).toBe(0);
});

it('a subscriber that throws never stops the others', () => {
  const mutations = exposed.mutations as Mutations;
  const seen: string[] = [];
  const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const a = mutations.onToolExecuted(() => {
    throw new Error('boom');
  });
  const b = mutations.onToolExecuted((d) => seen.push(d.action));
  ipc.emit('mutations:tool-executed', {}, { action: 'scene_create', result: null, timestamp: 2 });
  expect(seen).toEqual(['scene_create']);
  a();
  b();
  spy.mockRestore();
});
