/**
 * S-472 (doc 12 §3.2 R13, sample-track-create.ts): a loop whose clip does not land is not created. Before,
 * the failed clip add only warned: the caller got a "created" silent track, its row bound and stamped
 * with the sasTrackId. Now the empty engine track and the row are both removed and the create throws a
 * PluginError ENGINE_ERROR carrying the engine's code. A failed track create drops its row too.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

type R = { ok: boolean; data?: unknown; error?: string; errorCode?: string; retryable?: boolean };
const engine = {
  getOrCreateScene: jest.fn<(s: string) => Promise<R>>(),
  createTrack: jest.fn<(...a: unknown[]) => Promise<R>>(),
  addAudioClip: jest.fn<(...a: unknown[]) => Promise<R>>(),
  deleteTrack: jest.fn<(t: string) => Promise<R>>(),
  setTrackVolume: jest.fn<(...a: unknown[]) => Promise<R>>(),
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async (): Promise<typeof engine> => engine,
}));

const rows = new Map<string, { id: string; engineTrackId?: string }>();
const svc = {
  getSampleById: jest.fn((id: string) => (id === 'smp-1' ? { id, filename: 'kick.wav', filePath: '/lib/kick.wav' } : undefined)),
  createSampleTrack: jest.fn((o: { displayName: string }) => {
    const row = { id: 'row-1', displayName: o.displayName, volume: 0.75 };
    rows.set(row.id, row);
    return row;
  }),
  updateSampleTrack: jest.fn((id: string, patch: { engineTrackId: string }) => {
    const r = rows.get(id);
    if (r) r.engineTrackId = patch.engineTrackId;
  }),
  deleteSampleTrack: jest.fn((id: string) => rows.delete(id)),
};
jest.mock('../sample-library-service', () => ({ getSampleLibraryService: (): typeof svc => svc }));
const mockRegister = jest.fn();
jest.mock('../../ipc', () => ({ registerSampleTrackIdMapping: (...a: unknown[]): unknown => mockRegister(...a) }));
const mockRoute = jest.fn(async () => undefined);
jest.mock('../panel-bus-route', () => ({ routeSampleTrackToLoopsBus: (): Promise<undefined> => mockRoute() }));

import { createSampleTrackInScene } from '../sample-track-create';
import { PluginError } from '../../../shared/types/plugin-sdk.types';

const OPTS = { projectId: 'p1', sceneId: 'scene-1', sampleId: 'smp-1' };

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  rows.clear();
  engine.getOrCreateScene.mockResolvedValue({ ok: true, data: { sceneId: 'eng-scene-1' } });
  engine.createTrack.mockResolvedValue({ ok: true, data: 'eng-t1' });
  engine.addAudioClip.mockResolvedValue({ ok: true, data: 'clip-1' });
  engine.deleteTrack.mockResolvedValue({ ok: true, data: true });
  engine.setTrackVolume.mockResolvedValue({ ok: true });
});

describe('createSampleTrackInScene: a failed clip add creates nothing (S-472 R13)', () => {
  it('deletes the empty engine track and the row, and throws ENGINE_ERROR with the engine code', async () => {
    engine.addAudioClip.mockResolvedValue({ ok: false, error: 'file unreadable', errorCode: 'AUDIO_FILE_INVALID', retryable: false });
    const err = await createSampleTrackInScene(OPTS).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PluginError);
    expect((err as PluginError).code).toBe('ENGINE_ERROR');
    expect((err as PluginError).message).toMatch(/file unreadable/);
    expect((err as PluginError).details).toEqual({ reason: 'AUDIO_FILE_INVALID', retryable: false });
    expect(engine.deleteTrack).toHaveBeenCalledWith('eng-t1');
    expect(svc.deleteSampleTrack).toHaveBeenCalledWith('row-1');
    expect(rows.size).toBe(0);
    // Nothing downstream ran: no id mapping, no bus routing, no engine id on a row.
    expect(svc.updateSampleTrack).not.toHaveBeenCalled();
    expect(mockRegister).not.toHaveBeenCalled();
    expect(mockRoute).not.toHaveBeenCalled();
  });

  it('still fails (and drops the row) when the empty track cannot be deleted', async () => {
    engine.addAudioClip.mockResolvedValue({ ok: false, error: 'boom' });
    engine.deleteTrack.mockResolvedValue({ ok: false, error: 'gone' });
    await expect(createSampleTrackInScene(OPTS)).rejects.toMatchObject({ code: 'ENGINE_ERROR' });
    expect(rows.size).toBe(0);
  });

  it('a failed engine track create drops the row it wrote', async () => {
    engine.createTrack.mockResolvedValue({ ok: false, error: 'no scene' });
    await expect(createSampleTrackInScene(OPTS)).rejects.toMatchObject({ code: 'ENGINE_ERROR' });
    expect(svc.deleteSampleTrack).toHaveBeenCalledWith('row-1');
    expect(engine.addAudioClip).not.toHaveBeenCalled();
  });

  it('a clip that lands creates the loop as before', async () => {
    const created = await createSampleTrackInScene(OPTS);
    expect(created).toEqual({ dbId: 'row-1', engineTrackId: 'eng-t1', displayName: 'kick.wav', filePath: '/lib/kick.wav' });
    expect(svc.deleteSampleTrack).not.toHaveBeenCalled();
    expect(mockRegister).toHaveBeenCalledWith('eng-t1', 'row-1');
  });
});
