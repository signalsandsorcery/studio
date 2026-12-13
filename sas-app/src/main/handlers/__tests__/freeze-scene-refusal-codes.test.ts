/**
 * S-040 (4, main-side half): the scene-header ❄ IPC (`freeze:scene`) reports
 * each failed track's TYPED refusal code next to its text (Steve, D-027:
 * "Repair box improvements"), so the renderer can offer "Open repair box" for
 * a `duplicate_sampler` refusal without reading the message. Additive: the
 * existing `failed` strings are unchanged. The invoke's return value crosses
 * Electron's IPC whole (unlike a thrown error, which keeps only its message),
 * so no preload change is needed.
 */

import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const mockHandlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();

jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => Promise<unknown>): void => {
      mockHandlers.set(channel, fn);
    },
    removeHandler: jest.fn(),
  },
  app: { getPath: jest.fn().mockReturnValue('/mock/path') },
  BrowserWindow: jest.fn(),
  shell: { openExternal: jest.fn() },
  dialog: { showMessageBox: jest.fn() },
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: (): { id: string } => ({ id: 'proj-1' }) },
}));
jest.mock('../../services/domain-event-bus', () => ({
  DomainEventBus: { getInstance: (): { emit: () => void } => ({ emit: (): void => undefined }) },
}));
jest.mock('../../services/playback-rule-engine', () => ({ getPlaybackRuleEngine: (): Record<string, never> => ({}) }));
const mockBatch = jest.fn<() => Promise<unknown>>();
jest.mock('../../services/track-freeze-service', () => ({
  freezeSceneTracksByDbSceneId: (...args: unknown[]) => mockBatch(...(args as [])),
}));

import { registerProjectBindingHandlers } from '../project-binding';

describe('S-040: freeze:scene carries the typed refusal code per failed track', () => {
  beforeEach(() => {
    mockHandlers.clear();
    registerProjectBindingHandlers();
  });

  it('a duplicate_sampler refusal is reported with its code and engine track id; the text list is unchanged', async () => {
    mockBatch.mockResolvedValue({
      done: [{ engineTrackId: '3595', label: 'drum-kick', rendered: false }],
      skipped: [],
      failed: [
        { label: 'drum-1783098871073', error: 'Cannot unfreeze "drum-1783098871073": …', code: 'duplicate_sampler', engineTrackId: '2019' },
        { label: 'lead', error: 'boom', engineTrackId: '4100' },
      ],
    });

    const res = (await mockHandlers.get('freeze:scene')!({}, { sceneId: 'scene-1', unfreeze: true })) as Record<string, unknown>;

    expect(res).toEqual({
      success: false,
      done: ['drum-kick'],
      skipped: [],
      failed: ['drum-1783098871073: Cannot unfreeze "drum-1783098871073": …', 'lead: boom'],
      refusals: [{ label: 'drum-1783098871073', code: 'duplicate_sampler', engineTrackId: '2019' }],
    });
  });

  it('a clean batch reports no refusals', async () => {
    mockBatch.mockResolvedValue({ done: [], skipped: ['x'], failed: [] });

    const res = (await mockHandlers.get('freeze:scene')!({}, { sceneId: 'scene-1' })) as Record<string, unknown>;

    expect(res).toMatchObject({ success: true, refusals: [] });
  });
});
