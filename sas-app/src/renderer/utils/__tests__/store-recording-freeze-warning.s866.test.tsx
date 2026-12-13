/**
 * S-866 A3 (ADR 0010 S-866 amendment 8.3 "Freeze"): before a freeze replaces recorded clips (clips attached from the
 * recording store), the app asks once in its own dialog, never window.confirm. Only under the store-recording lab
 * switch; a track or scene with no recorded clips freezes as today with no prompt; cancel freezes nothing. Freeze ALL
 * asks once with the total over its scenes. When the clips cannot be counted it still asks, and says so.
 */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';

const mockInvoke = jest.fn();
const mockExecute = jest.fn();
(window as unknown as { electronAPI: unknown }).electronAPI = {
  pluginHost: { invoke: mockInvoke, subscribe: jest.fn() },
  tools: { execute: mockExecute },
};

import { RecordedClipsFreezeConfirm } from '../../components/RecordedClipsFreezeConfirm';
import { FREEZE_UNCHECKED_MESSAGE, confirmFreezeOverRecordedClips, freezeWarningMessage, resetStoreRecordingUiForTests } from '../store-recording-ui';
import { RendererPluginHost } from '../../services/renderer-plugin-host';
import { runFreezeAllBatch, type FreezeSceneIpcResult } from '../freeze-all-batch';
import { resetFreezeToggleForTests } from '../freeze-toggle';

type W = { __SAS_STORE_RECORDING_LAB__?: boolean };
const TRACKS = [
  { trackId: 't-bass', name: 'Bass', sceneId: 's1', sceneName: 'Verse', plugins: 1, recordedClips: 2 },
  { trackId: 't-lead', name: 'Lead', sceneId: 's1', sceneName: 'Verse', plugins: 2, recordedClips: 0 },
  { trackId: 't-pad', name: 'Pad', sceneId: 's2', sceneName: 'Chorus', plugins: 1, recordedClips: 1 },
  { trackId: 't-audio', name: 'Audio', sceneId: 's3', sceneName: 'Bridge', plugins: 0, recordedClips: 4 },
];
const DIALOG = 'recorded-clips-freeze-confirm-modal';

function answerTracks(tracks: typeof TRACKS): void {
  mockExecute.mockImplementation(async (name: string) =>
    name === 'recording_tracks' ? { success: true, result: { success: true, action: name, message: '', changes: { tracks } } } : { success: false, error: 'unexpected' }
  );
}

let confirmSpy: jest.SpyInstance;
beforeEach(() => {
  resetStoreRecordingUiForTests();
  resetFreezeToggleForTests();
  mockInvoke.mockReset().mockResolvedValue({ frozen: false });
  mockExecute.mockReset();
  answerTracks(TRACKS);
  (window as unknown as W).__SAS_STORE_RECORDING_LAB__ = true;
  confirmSpy = jest.spyOn(window, 'confirm').mockImplementation(() => true);
});
afterEach(() => {
  delete (window as unknown as W).__SAS_STORE_RECORDING_LAB__;
  confirmSpy.mockRestore();
});

/** Start `run`, wait for the dialog, answer it, and return what `run` resolved. */
async function answer<T>(run: () => Promise<T>, button: 'confirm' | 'cancel'): Promise<{ result: T; message: string }> {
  let p!: Promise<T>;
  act(() => {
    p = run();
  });
  const modal = await screen.findByTestId(DIALOG);
  const message = screen.getByTestId('recorded-clips-freeze-confirm-message').textContent ?? '';
  expect(modal).toBeTruthy();
  await act(async () => {
    fireEvent.click(screen.getByTestId(`recorded-clips-freeze-confirm-${button}`));
  });
  return { result: await p, message };
}

describe('the freeze warning words', () => {
  it('are plain, with the count and no ids', () => {
    expect(freezeWarningMessage(3)).toBe(
      'Freezing replaces 3 recorded clip(s) with frozen audio, which sounds the same. The recordings are kept and can be added again or discarded.'
    );
  });
});

describe("a track's freeze toggle (RendererPluginHost.freezeTrack)", () => {
  it('a track with recorded clips asks; cancel freezes nothing', async () => {
    render(<RecordedClipsFreezeConfirm />);
    const host = new RendererPluginHost('@signalsandsorcery/test-plugin');
    const { message } = await answer(() => host.freezeTrack('t-bass'), 'cancel');
    expect(message).toBe(freezeWarningMessage(2));
    expect(mockInvoke.mock.calls.map((c) => c[1])).toEqual(['getTrackFreezeState']);
    expect(screen.queryByTestId(DIALOG)).toBeNull();
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('confirm freezes', async () => {
    render(<RecordedClipsFreezeConfirm />);
    const host = new RendererPluginHost('@signalsandsorcery/test-plugin');
    await answer(() => host.freezeTrack('t-bass'), 'confirm');
    expect(mockInvoke.mock.calls.map((c) => c[1])).toEqual(['freezeTrack']);
  });

  it('a track with no recorded clips freezes at once, no prompt', async () => {
    render(<RecordedClipsFreezeConfirm />);
    const host = new RendererPluginHost('@signalsandsorcery/test-plugin');
    await act(async () => {
      await host.freezeTrack('t-lead');
    });
    expect(screen.queryByTestId(DIALOG)).toBeNull();
    expect(mockInvoke.mock.calls.map((c) => c[1])).toEqual(['freezeTrack']);
  });

  it('switch off: no tool is read, no prompt, the freeze runs as today', async () => {
    delete (window as unknown as W).__SAS_STORE_RECORDING_LAB__;
    render(<RecordedClipsFreezeConfirm />);
    const host = new RendererPluginHost('@signalsandsorcery/test-plugin');
    await act(async () => {
      await host.freezeTrack('t-bass');
    });
    expect(mockExecute).not.toHaveBeenCalled();
    expect(screen.queryByTestId(DIALOG)).toBeNull();
    expect(mockInvoke.mock.calls.map((c) => c[1])).toEqual(['freezeTrack']);
  });
});

describe('a scene freeze scope', () => {
  it('counts only tracks with plugins (a scene freeze skips the others)', async () => {
    render(<RecordedClipsFreezeConfirm />);
    await expect(confirmFreezeOverRecordedClips({ sceneIds: ['s3'] })).resolves.toBe(true);
    expect(screen.queryByTestId(DIALOG)).toBeNull();
    const { result, message } = await answer(() => confirmFreezeOverRecordedClips({ sceneIds: ['s1'] }), 'confirm');
    expect(result).toBe(true);
    expect(message).toBe(freezeWarningMessage(2));
  });

  it('a failed read still asks, saying the clips could not be checked; the user chooses', async () => {
    mockExecute.mockResolvedValue({ success: false, error: 'nope' });
    render(<RecordedClipsFreezeConfirm />);
    const cancelled = await answer(() => confirmFreezeOverRecordedClips({ sceneIds: ['s1'] }), 'cancel');
    expect(cancelled).toEqual({ result: false, message: FREEZE_UNCHECKED_MESSAGE });
    const confirmed = await answer(() => confirmFreezeOverRecordedClips({ trackIds: ['t-lead'] }), 'confirm');
    expect(confirmed).toEqual({ result: true, message: FREEZE_UNCHECKED_MESSAGE });
  });

  it('a refused read (the tool answered, no tracks) asks too', async () => {
    mockExecute.mockResolvedValue({ success: true, result: { success: false, action: 'recording_tracks', message: 'not loaded', error: 'NO_PROJECT' } });
    render(<RecordedClipsFreezeConfirm />);
    const { message } = await answer(() => confirmFreezeOverRecordedClips({ sceneIds: ['s1'] }), 'confirm');
    expect(message).toBe(FREEZE_UNCHECKED_MESSAGE);
  });

  it('a legacy project (no recording store) freezes with no prompt', async () => {
    mockExecute.mockResolvedValue({ success: true, result: { success: false, action: 'recording_tracks', message: '', error: 'UNSUPPORTED_IN_LEGACY_PROJECT' } });
    render(<RecordedClipsFreezeConfirm />);
    await expect(confirmFreezeOverRecordedClips({ sceneIds: ['s1'] })).resolves.toBe(true);
    expect(screen.queryByTestId(DIALOG)).toBeNull();
  });
});

describe('Freeze ALL', () => {
  const scenes = [
    { id: 's1', name: 'Verse' },
    { id: 's2', name: 'Chorus' },
  ];
  const states = { s1: { frozen: 0, freezable: 2 }, s2: { frozen: 0, freezable: 1 } };
  const totals = { frozen: 0, freezable: 3 };

  function batch(freezeScene: jest.Mock): Promise<unknown> {
    return runFreezeAllBatch({
      scenes,
      states,
      totals,
      freezeScene: freezeScene as unknown as (id: string, u: boolean) => Promise<FreezeSceneIpcResult>,
      confirm: (sceneIds: string[]) => confirmFreezeOverRecordedClips({ sceneIds }),
    });
  }

  it('asks once with the total over its scenes; cancel freezes nothing', async () => {
    render(<RecordedClipsFreezeConfirm />);
    const freezeScene = jest.fn(async () => ({ success: true, done: ['x'] }));
    const { result, message } = await answer(() => batch(freezeScene), 'cancel');
    expect(result).toBeNull();
    expect(message).toBe(freezeWarningMessage(3));
    expect(freezeScene).not.toHaveBeenCalled();
    expect(mockExecute.mock.calls.filter((c) => c[0] === 'recording_tracks')).toHaveLength(1);
  });

  it('confirm runs every scene, with no second prompt', async () => {
    render(<RecordedClipsFreezeConfirm />);
    const freezeScene = jest.fn(async () => ({ success: true, done: ['x'] }));
    await answer(() => batch(freezeScene), 'confirm');
    expect(freezeScene.mock.calls.map((c: unknown[]) => c[0])).toEqual(['s1', 's2']);
    expect(screen.queryByTestId(DIALOG)).toBeNull();
  });

  it('an unfreeze never asks', async () => {
    render(<RecordedClipsFreezeConfirm />);
    const freezeScene = jest.fn(async () => ({ success: true, done: ['x'] }));
    await act(async () => {
      await runFreezeAllBatch({ scenes, states: { s1: { frozen: 2, freezable: 2 } }, totals: { frozen: 2, freezable: 3 }, direction: 'unfreeze', freezeScene, confirm: async () => false });
    });
    expect(freezeScene.mock.calls.map((c: unknown[]) => c[0])).toEqual(['s1']); // the confirm is never consulted
    expect(screen.queryByTestId(DIALOG)).toBeNull();
  });
});
