/**
 * @jest-environment node
 *
 * #614: the renderer logged MaxListenersExceededWarning on `domain:event`. Every subscriber (the panel-list refresh's
 * five types, the core document reload, the orchestrator, binding, routing, scene levels, ...) added its own
 * ipcRenderer listener, so a project open held 13+ at once with nothing leaking. Now ONE ipcRenderer listener fans out
 * to all subscribers and goes away with the last of them, so the count stays flat whatever mounts and unmounts.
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

type DomainEvent = { type: string; timestamp: number; payload: Record<string, unknown> };
type Events = {
  onDomainEvent: (typeOrCallback: string | ((e: DomainEvent) => void), cb?: (e: DomainEvent) => void) => () => void;
  removeListeners: () => void;
};
const events = (): Events => exposed.events as Events;
const send = (type: string): boolean => ipc.emit('domain:event', {}, { type, timestamp: 1, payload: {} });

beforeAll(async () => {
  await import('../index');
});

afterEach(() => {
  events().removeListeners();
});

it('forwards the rendered Save and Save As revision without changing older one-argument calls', async () => {
  const { ipcRenderer } = await import('electron');
  const invoke = ipcRenderer.invoke as jest.Mock;
  const binding = exposed.binding as Record<string, (id: string, revision?: string) => Promise<unknown>>;
  const id = 'core:/scratch/A.sasproject';
  for (const [method, channel] of [['saveProject', 'project:save'], ['saveProjectAs', 'project:saveAs']]) {
    invoke.mockClear();
    const refusal = { success: false, errorCode: 'PROJECT_CHANGED' };
    invoke.mockResolvedValueOnce(refusal);
    expect(await binding[method](id, 'binding-13')).toEqual(refusal);
    await binding[method](id);
    expect(invoke.mock.calls).toEqual([[channel, id, 'binding-13'], [channel, id]]);
  }
});

it('one ipcRenderer listener serves every subscriber; it goes away with the last one', () => {
  const seen: string[] = [];
  const offs = Array.from({ length: 20 }, (_, i) => events().onDomainEvent('track:created', (e) => seen.push(`${i}:${e.type}`)));
  expect(ipc.listenerCount('domain:event')).toBe(1);
  send('track:created');
  expect(seen).toHaveLength(20);
  for (const off of offs.slice(0, 19)) off();
  expect(ipc.listenerCount('domain:event')).toBe(1);
  offs[19]();
  expect(ipc.listenerCount('domain:event')).toBe(0);
});

it('stays flat across repeated mount / unmount cycles (a project switch remounts the panels)', () => {
  const counts: number[] = [];
  for (let cycle = 0; cycle < 10; cycle++) {
    const offs = ['plugin:enabled', 'plugin:disabled', 'panel:order-changed', 'core:document-changed', 'scene:level-changed'].map((t) =>
      events().onDomainEvent(t, () => undefined)
    );
    offs.push(events().onDomainEvent(() => undefined));
    counts.push(ipc.listenerCount('domain:event'));
    for (const off of offs) off();
  }
  expect(counts).toEqual(Array(10).fill(1));
  expect(ipc.listenerCount('domain:event')).toBe(0);
});

it('keeps each subscription\'s type filter, also for one callback under two types', () => {
  const typed: string[] = [];
  const all: string[] = [];
  const both = (e: DomainEvent): number => typed.push(e.type);
  const offA = events().onDomainEvent('scene:created', both);
  const offB = events().onDomainEvent('scene:deleted', both);
  const offAll = events().onDomainEvent((e) => all.push(e.type));
  send('scene:created');
  send('track:created');
  send('scene:deleted');
  expect(typed).toEqual(['scene:created', 'scene:deleted']);
  expect(all).toEqual(['scene:created', 'track:created', 'scene:deleted']);
  offA();
  send('scene:created');
  send('scene:deleted');
  expect(typed).toEqual(['scene:created', 'scene:deleted', 'scene:deleted']);
  offB();
  offAll();
  expect(ipc.listenerCount('domain:event')).toBe(0);
});

it('an unsubscribe called twice removes nothing else', () => {
  const seen: string[] = [];
  const off = events().onDomainEvent('lyrics:changed', () => seen.push('a'));
  const keep = events().onDomainEvent('lyrics:changed', () => seen.push('b'));
  off();
  off();
  send('lyrics:changed');
  expect(seen).toEqual(['b']);
  keep();
});

it('a subscriber that throws never stops the others', () => {
  const seen: string[] = [];
  const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const a = events().onDomainEvent(() => {
    throw new Error('boom');
  });
  const b = events().onDomainEvent((e) => seen.push(e.type));
  send('recording:stopped');
  expect(seen).toEqual(['recording:stopped']);
  a();
  b();
  spy.mockRestore();
});
