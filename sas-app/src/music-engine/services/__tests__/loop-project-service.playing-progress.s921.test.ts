/**
 * S-921 (D-726): the progress bar is the PLAYING scene's, over the playing scene's length, while a switch is queued
 * (the active scene is already the target); after the hand-over it is the new scene's, over its own length.
 * Steve: "each scene can be a differnt bar length, this needs to always be factored in".
 */

import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { LoopProjectServiceCore } from '../loop-project-service';

type Testable = {
  currentProject: unknown;
  isPlaying: boolean;
  lastTransportTimestamp: number;
  emit: (event: string, ...args: unknown[]) => void;
  setPlayingSceneId: (id: string | null) => void;
  pollTransportState: () => Promise<void>;
};

const project = {
  activeSceneId: 'halftime',
  scenes: [
    { id: 'fminor', bars: 16 },
    { id: 'halftime', bars: 8 },
  ],
};

function service(): { svc: Testable; emit: jest.Mock } {
  const svc = Object.create(LoopProjectServiceCore.prototype) as Testable;
  const emit = jest.fn();
  svc.emit = emit as unknown as Testable['emit'];
  svc.currentProject = project;
  svc.isPlaying = true;
  svc.lastTransportTimestamp = 0;
  return { svc, emit };
}

let stamp = 1;
function transportAt(measures: number): void {
  stamp += 1;
  (window as unknown as { electronAPI?: unknown }).electronAPI = {
    system: { getTransportState: async (): Promise<unknown> => ({ success: true, isPlaying: true, measures, timestamp: stamp }) },
  };
}

function lastProgress(emit: jest.Mock): number {
  const calls = emit.mock.calls.filter((c) => c[0] === 'playback-position-updated');
  return calls[calls.length - 1]?.[1] as number;
}

describe('S-921 LoopProjectService progress follows the playing scene', () => {
  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it.each(['newer', 'replacement', 'handover'])('S-1115: ignore delayed transport after %s', async mode => {
    const { svc, emit } = service();
    let resolve!: (value: unknown) => void;
    const getTransportState = jest.fn<() => Promise<unknown>>()
      .mockImplementationOnce(() => new Promise<unknown>(r => { resolve = r; }))
      .mockResolvedValue({ success: true, timestamp: 12, isPlaying: false, measures: 0 });
    (window as unknown as { electronAPI?: unknown }).electronAPI = { system: { getTransportState } };
    const first = svc.pollTransportState();
    if (mode === 'newer') await svc.pollTransportState();
    if (mode === 'replacement') svc.currentProject = { ...project };
    if (mode === 'handover') svc.setPlayingSceneId('fminor');
    const before = [svc.isPlaying, svc.lastTransportTimestamp];
    emit.mockClear();
    resolve({ success: true, timestamp: 11, isPlaying: true, measures: 7 });
    await first;
    expect([svc.isPlaying, svc.lastTransportTimestamp]).toEqual(before);
    expect(emit).not.toHaveBeenCalled();
  });

  it('queued 16 -> 8: bar 10 of the playing 16-bar scene reads 10/16, not bar 2 of the 8-bar target', async () => {
    const { svc, emit } = service();
    svc.setPlayingSceneId('fminor');
    transportAt(9.5); // the transport position is within the playing loop
    await svc.pollTransportState();
    expect(lastProgress(emit)).toBe(10 / 16);
  });

  it('after the hand-over: the new 8-bar scene from bar 1', async () => {
    const { svc, emit } = service();
    svc.setPlayingSceneId('halftime');
    transportAt(0.2); // the loop restarted at the hand-over
    await svc.pollTransportState();
    expect(lastProgress(emit)).toBe(1 / 8);
  });

  it('no queue state: the active scene, as before', async () => {
    const { svc, emit } = service();
    svc.setPlayingSceneId(null);
    transportAt(3.5);
    await svc.pollTransportState();
    expect(lastProgress(emit)).toBe(4 / 8);
  });
});
