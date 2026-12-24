/**
 * @jest-environment node
 *
 * The lanes' waveforms after a stem render on a project of the Rust core. The renderer re-asks `arrangement:getPeaks`
 * only when the view's `stems` change (useLanePeaks' stemsToken). A Play that rendered the missing stems itself (and an
 * export, and the agents' arrangement_play) pushed nothing, so the view kept its old stems, the lanes never asked
 * again and drew no waveforms. Every render that registers a stem now pushes `arrangement:stems-status` with the
 * layers' states read from the core after the render.
 * No engine, no DB.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('electron', () => ({
  ipcMain: { handle: (): void => undefined, on: (): void => undefined, removeHandler: (): void => undefined },
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));

import { FakeCore, installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { FakeCoreTransport } from './fixtures/core-s522-fake-transport';
import { activeCoreDocument } from '../core-document-runtime';
import { _setCoreArrangementListingForTests, arrangementListing } from '../core-arrangement-doc';
import { _resetCoreSessionStemsForTests, _setCoreTransportEngineForTests, cueCoreArrangement } from '../core-arrangement-transport';
import { ensureCoreStems } from '../../tools/core/core-transport-handlers';
import { _setCorePlayBroadcastForTests, _setCorePlayLockForTests, coreIpcPlay } from '../core-arrangement-ipc';
import { _resetCorePaneForTests, _setCorePaneBroadcastForTests, noteCorePaneSessionChanged, tellWhenLoaded } from '../core-arrangement-pane';
import type { ArrangementStemsStatusEvent } from '../../../shared/types/arrangement-editor.types';

const ARR = '77777777-7777-4777-8777-777777777777';
const passLock = <T,>(fn: () => Promise<T>): Promise<T> => fn();

let fake: FakeCoreTransport;
let pushed: Array<{ channel: string; payload: unknown }>;

function target(): { projectId: string; arrangementId: string; doc: NonNullable<ReturnType<typeof activeCoreDocument>>['doc'] } {
  const d = activeCoreDocument();
  if (!d) throw new Error('no doc');
  return { projectId: d.state.id, arrangementId: ARR, doc: d.doc };
}

function stemsPushes(): ArrangementStemsStatusEvent[] {
  return pushed.filter((p) => p.channel === 'arrangement:stems-status').map((p) => p.payload as ArrangementStemsStatusEvent);
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  installFakeCore(new FakeCore());
  _setCoreArrangementListingForTests(() => [arrangementListing(ARR)]);
  fake = new FakeCoreTransport(() => activeCoreDocument()?.doc ?? null);
  fake.arrangements.add(ARR);
  _setCoreTransportEngineForTests(fake);
  pushed = [];
  const record = (channel: string, payload: unknown): void => void pushed.push({ channel, payload });
  _setCorePaneBroadcastForTests(record);
  _setCorePlayBroadcastForTests(record);
});


afterEach(() => {
  _resetCorePaneForTests();
  _setCorePlayLockForTests(null);
  _setCorePlayBroadcastForTests(null);
  _setCoreTransportEngineForTests(null);
  _setCoreArrangementListingForTests(null);
  _resetCoreSessionStemsForTests();
  uninstallFakeCore();
  jest.restoreAllMocks();
});

describe('a stem render on core tells the pane its stems changed (the lanes re-ask their waveforms)', () => {
  it('Play that renders the missing stems pushes stems-status for this project, every rendered layer fresh', async () => {
    const before = await cueCoreArrangement(ARR);
    expect(before.ok).toBe(true);
    const missing = before.ok ? [...before.data.missingStems.map((m) => m.trackId), ...before.data.tracks.filter((t) => t.missingStem).map((t) => t.trackId)] : [];
    expect(missing.length).toBeGreaterThan(0);

    expect(await coreIpcPlay()).toEqual({ ok: true, data: true });

    const ev = stemsPushes();
    expect(ev).toHaveLength(1);
    expect(ev[0].projectId).toBe(target().projectId);
    const states = Object.fromEntries(ev[0].layers.map((l) => [l.trackId, l.state]));
    for (const id of missing) expect(states[id]).toBe('fresh');
    expect(ev[0]).toMatchObject({ staleCount: 0, renderingCount: 0, upToDate: true, rendering: false });
  });

  it('a render outside the pane (the agents\' arrangement_play, an export: ensureCoreStems) pushes it too', async () => {
    const r = await ensureCoreStems(target(), undefined, passLock);
    expect(r.ok && r.data.rendered).toBeGreaterThan(0);
    expect(stemsPushes()).toHaveLength(1);
  });

  it('nothing rendered (every stem fresh) pushes nothing', async () => {
    expect((await ensureCoreStems(target(), undefined, passLock)).ok).toBe(true);
    pushed = [];
    const again = await ensureCoreStems(target(), undefined, passLock);
    expect(again.ok && again.data.rendered).toBe(0);
    expect(stemsPushes()).toHaveLength(0);
  });

  it('a layer whose render failed stays missing in the push (Render stale still offers it)', async () => {
    const { IDS } = await import('./fixtures/core-s3-transcripts');
    fake.failRenderOf = IDS.bass;
    const r = await ensureCoreStems(target(), undefined, passLock);
    expect(r.ok && r.data.failed.length).toBe(1);
    const ev = stemsPushes();
    expect(ev).toHaveLength(1);
    const bass = ev[0].layers.find((l) => l.trackId === IDS.bass);
    expect(bass?.state).toBe('missing');
    expect(ev[0].staleCount).toBeGreaterThan(0);
    expect(ev[0].upToDate).toBe(false);
  });

  it('files still loading when the page looked: it is told once they are there, and only the open project', async () => {
    await cueCoreArrangement(ARR);
    pushed = [];
    fake.loadingReads = 2;
    await Promise.all([tellWhenLoaded(target().projectId), tellWhenLoaded(target().projectId)]);
    expect(fake.loadingReads).toBe(0);
    expect(stemsPushes()).toMatchObject([{ projectId: target().projectId, rendering: false }]);
    await tellWhenLoaded('another project');
    expect(stemsPushes()).toHaveLength(1);
  });

  it('another song opened while the files of the first are still loading is told too, and the first is not', async () => {
    await cueCoreArrangement(ARR);
    pushed = [];
    fake.loadingReads = 1;
    const first = tellWhenLoaded('the song before');
    noteCorePaneSessionChanged();
    await tellWhenLoaded(target().projectId);
    await first;
    expect(stemsPushes()).toMatchObject([{ projectId: target().projectId, rendering: false }]);
  });

  it('files that do not come are asked for ever more slowly, and are still told when they do', async () => {
    await cueCoreArrangement(ARR);
    jest.useFakeTimers();
    try {
      pushed = [];
      fake.loadingReads = Number.MAX_SAFE_INTEGER;
      const reads = (): number => Number.MAX_SAFE_INTEGER - fake.loadingReads;
      const told = tellWhenLoaded(target().projectId);
      await jest.advanceTimersByTimeAsync(2_000);
      expect(reads()).toBeGreaterThanOrEqual(9);
      await jest.advanceTimersByTimeAsync(598_000);
      const before = reads();
      expect(before).toBeLessThan(170);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(reads() - before).toBeLessThanOrEqual(12);
      fake.loadingReads = 0;
      await jest.advanceTimersByTimeAsync(5_000);
      await told;
      expect(stemsPushes()).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
