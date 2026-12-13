/**
 * Engine methods the freeze snapshot (S-023) reads and writes, as jest mocks
 * backed by a tiny in-memory plugin-state store.
 *
 * Freeze now captures every plugin's state + the mix + the bus membership
 * before it renders, and unfreeze restores + verifies them. Suites that
 * exercise freeze with a hand-built mock engine spread these into it. The
 * default behaviour models a healthy engine: state reads return what was
 * last written (or a deterministic per-slot blob), the mix is unity/centre,
 * and the track feeds no panel bus.
 */

import { jest } from '@jest/globals';

type AnyFn = (...args: never[]) => unknown;

export interface FreezeSnapshotMockMethods {
  getRawPluginState: jest.Mock<AnyFn>;
  setRawPluginState: jest.Mock<AnyFn>;
  getPluginState: jest.Mock<AnyFn>;
  setPluginState: jest.Mock<AnyFn>;
  getTrackInfo: jest.Mock<AnyFn>;
  listPanelBuses: jest.Mock<AnyFn>;
  routePanelBusTrack: jest.Mock<AnyFn>;
  loadPlugin: jest.Mock<AnyFn>;
  movePlugin: jest.Mock<AnyFn>;
}

export function freezeSnapshotMockMethods(): FreezeSnapshotMockMethods {
  const raw = new Map<string, string>();
  const vt = new Map<string, string>();
  const key = (trackId: unknown, index: unknown): string => `${String(trackId)}#${String(index)}`;
  return {
    getRawPluginState: jest.fn(async (trackId: unknown, index: unknown) => ({
      ok: true,
      data: { state: raw.get(key(trackId, index)) ?? `raw-state-${String(trackId)}-${String(index)}` },
    })) as unknown as jest.Mock<AnyFn>,
    setRawPluginState: jest.fn(async (trackId: unknown, index: unknown, state: unknown) => {
      raw.set(key(trackId, index), String(state));
      return { ok: true, data: { success: true } };
    }) as unknown as jest.Mock<AnyFn>,
    getPluginState: jest.fn(async (trackId: unknown, index: unknown) => ({
      ok: true,
      data: vt.get(key(trackId, index)) ?? `<PLUGIN slot="${String(index)}"/>`,
    })) as unknown as jest.Mock<AnyFn>,
    setPluginState: jest.fn(async (trackId: unknown, index: unknown, state: unknown) => {
      vt.set(key(trackId, index), String(state));
      return { ok: true };
    }) as unknown as jest.Mock<AnyFn>,
    getTrackInfo: jest.fn(async (trackId: unknown) => ({
      ok: true,
      data: { id: String(trackId), index: 0, name: 'track', muted: false, solo: false, volume: 0.75, pan: 0 },
    })) as unknown as jest.Mock<AnyFn>,
    listPanelBuses: jest.fn(async () => ({ ok: true, data: [] })) as unknown as jest.Mock<AnyFn>,
    routePanelBusTrack: jest.fn(async () => ({ ok: true })) as unknown as jest.Mock<AnyFn>,
    loadPlugin: jest.fn(async () => ({ ok: false, error: 'not modelled' })) as unknown as jest.Mock<AnyFn>,
    movePlugin: jest.fn(async () => ({ ok: true })) as unknown as jest.Mock<AnyFn>,
  };
}
