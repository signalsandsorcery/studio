/**
 * S-866 A3 (ADR 0010 S-866 amendment sections 9-11): the recorded-takes view under the Recorder panel. It lists the
 * store's sessions (inventory, then one read per session) with their parts, attached or waiting; "Add to track"
 * calls recording_attach; "Discard" asks first, then retires with the waiting parts discarded and deletes the audio
 * once the retire is complete, in that order. Refusals show their message and a full or blocked store its way out.
 * With the lab switch off nothing renders and no tool runs.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

let mockOpening: string | null = 'one';
jest.mock('../../contexts/BindingContext', () => ({
  useBinding: () => ({ boundProject: mockOpening && { projectId: 'A', bindingRevision: mockOpening } }),
}));
const mockExecute = jest.fn();
(window as unknown as { electronAPI: unknown }).electronAPI = { tools: { execute: mockExecute } };

import { PendingTakesPanel } from '../PendingTakesPanel';

type W = { __SAS_STORE_RECORDING_LAB__?: boolean };
const SID = '0123456789abcdef0123456789abcdef';
const TRACKS = [
  { trackId: 't-bass', name: 'Bass', sceneId: 's1', sceneName: 'Verse', plugins: 1, recordedClips: 1 },
  { trackId: 't-pad', name: 'Pad', sceneId: 's2', sceneName: 'Chorus', plugins: 1, recordedClips: 0 },
];

type Answer = { success: boolean; message?: string; error?: string; changes?: Record<string, unknown>; details?: Record<string, unknown>; remediation?: Record<string, unknown> };
let answers: Record<string, (p: Record<string, unknown>) => Answer>;

function ok(changes: Record<string, unknown>): Answer {
  return { success: true, message: '', changes };
}

beforeEach(() => {
  mockOpening = 'one';
  (window as unknown as W).__SAS_STORE_RECORDING_LAB__ = true;
  answers = {
    recording_sessions: (p) =>
      p.sessionId
        ? ok({
            sid: SID,
            state: 'stopped',
            startedAt: new Date(2026, 11, 2, 14, 32).getTime(),
            durationMs: 72_000,
            chunks: [
              { chunkIndex: 1, attached: true, trackId: 't-bass', trackName: 'Bass' },
              { chunkIndex: 2, attached: false },
              { chunkIndex: 3, attached: false },
            ],
          })
        : ok({ sessions: [{ sid: SID, revision: 3, state: 'stopped' }], cursor: null }),
    recording_tracks: () => ok({ tracks: TRACKS }),
    recording_attach: () => ok({ clipId: 'c-9' }),
    recording_session_retire: () => ok({ complete: true }),
    recording_audio_delete: () => ok({}),
  };
  mockExecute.mockReset().mockImplementation(async (name: string, params: Record<string, unknown>) => {
    const a = answers[name];
    return a ? { success: true, result: { action: name, ...a(params ?? {}) } } : { success: false, error: `unexpected ${name}` };
  });
});
afterEach(() => {
  delete (window as unknown as W).__SAS_STORE_RECORDING_LAB__;
});

function calls(): Array<[string, unknown]> {
  return mockExecute.mock.calls.map((c) => [c[0] as string, c[1]]);
}

async function mounted(): Promise<void> {
  render(<PendingTakesPanel />);
  await screen.findByTestId(`pending-take-${SID}`);
}

describe('PendingTakesPanel', () => {
  it('lists the session with its time, length and parts', async () => {
    await mounted();
    const take = screen.getByTestId(`pending-take-${SID}`);
    const at = new Date(2026, 11, 2, 14, 32);
    expect(take.textContent).toContain(`Recorded ${at.toLocaleDateString()} at ${at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`);
    expect(take.textContent).toContain('1 min 12 s long');
    expect(take.textContent).toContain('1 of 3 part(s) on a track, 2 waiting (or attached in another project)');
    expect(screen.getByTestId(`pending-take-part-${SID}-1`).textContent).toContain('Part 1: on Bass');
    expect(screen.getByTestId(`pending-take-part-${SID}-2`).textContent).toContain('Part 2: waiting (or attached in another project)');
    expect(screen.queryByTestId(`pending-take-add-${SID}-1`)).toBeNull(); // attached: nothing to add
    expect(take.textContent).not.toContain(SID); // no ids in the words
    expect(calls().slice(0, 2)).toEqual([
      ['recording_sessions', {}],
      ['recording_sessions', { sessionId: SID }],
    ]);
  });

  it('Add to track picks a track and attaches that part to it', async () => {
    await mounted();
    fireEvent.click(screen.getByTestId(`pending-take-add-${SID}-2`));
    fireEvent.change(screen.getByTestId('pending-take-track-select'), { target: { value: 't-pad' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('pending-take-add-confirm'));
    });
    expect(calls()).toContainEqual(['recording_attach', { sessionId: SID, chunkIndex: 2, trackId: 't-pad' }]);
  });

  it('ignores late inventory after a newer read has hidden the panel', async () => {
    await mounted();
    let release!: (v: unknown) => void;
    const late = new Promise<unknown>((resolve) => { release = resolve; });
    mockExecute.mockImplementationOnce(() => late);
    act(() => { window.dispatchEvent(new Event('sas:freeze-changed')); });
    answers.recording_sessions = () => ({ success: false, message: 'legacy', error: 'UNSUPPORTED_IN_LEGACY_PROJECT' });
    await act(async () => { window.dispatchEvent(new Event('sas:freeze-changed')); });
    expect(screen.queryByTestId('pending-takes')).toBeNull();
    await act(async () => {
      release({ success: true, result: { action: 'recording_sessions', ...ok({ sessions: [] }) } });
      await late;
    });
    expect(screen.queryByTestId('pending-takes')).toBeNull();
  });

  it('drops the picker when its destination has disappeared', async () => {
    await mounted();
    fireEvent.click(screen.getByTestId(`pending-take-add-${SID}-2`));
    expect(screen.getByTestId('pending-take-add-confirm')).toBeTruthy();
    answers.recording_tracks = () => ok({ tracks: [TRACKS[1]] });
    await act(async () => { window.dispatchEvent(new Event('sas:freeze-changed')); });
    expect(screen.queryByTestId('pending-take-add-confirm')).toBeNull();
    expect(calls().map((c) => c[0])).not.toContain('recording_attach');
  });

  it('withdraws the discard confirmation when the inventory changes', async () => {
    await mounted();
    fireEvent.click(screen.getByTestId(`pending-take-discard-${SID}`));
    expect(screen.getByTestId('pending-take-discard-confirm-message')).toBeTruthy();
    answers.recording_sessions = () => ok({ sessions: [] });
    await act(async () => { window.dispatchEvent(new Event('sas:freeze-changed')); });
    expect(screen.queryByTestId('pending-take-discard-confirm-message')).toBeNull();
    expect(calls().map((c) => c[0])).not.toContain('recording_session_retire');
  });

  it('Discard asks first; cancel runs nothing', async () => {
    await mounted();
    fireEvent.click(screen.getByTestId(`pending-take-discard-${SID}`));
    expect(screen.getByTestId('pending-take-discard-confirm-message').textContent).toContain('The 2 waiting part(s) of this take will be deleted');
    fireEvent.click(screen.getByTestId('pending-take-discard-confirm-cancel'));
    expect(calls().map((c) => c[0])).not.toContain('recording_session_retire');
  });

  it('Discard retires with the waiting parts discarded, then deletes the audio', async () => {
    await mounted();
    fireEvent.click(screen.getByTestId(`pending-take-discard-${SID}`));
    await act(async () => {
      fireEvent.click(screen.getByTestId('pending-take-discard-confirm-confirm'));
    });
    expect(screen.queryByTestId('pending-take-outcome')).toBeNull();
    const writes = calls().filter((c) => c[0] === 'recording_session_retire' || c[0] === 'recording_audio_delete');
    expect(writes).toEqual([
      ['recording_session_retire', { sessionId: SID, discard: [2, 3] }],
      ['recording_audio_delete', { sessionId: SID }],
    ]);
  });

  it.each([true, false])('keeps an uncertain deletion visible after Refresh regardless of retained audio (%s)', async (retained) => {
    let present = true;
    answers.recording_audio_delete = () => {
      present = retained;
      answers.recording_sessions = () => ok({ sessions: [] });
      return { success: false, message: 'Request timeout', error: 'RPC_TIMEOUT' };
    };
    await mounted();
    fireEvent.click(screen.getByTestId(`pending-take-discard-${SID}`));
    await act(async () => { fireEvent.click(screen.getByTestId('pending-take-discard-confirm-confirm')); });
    expect(present).toBe(retained);
    expect(screen.getByTestId('pending-take-outcome').textContent).toContain('could not confirm');
    await act(async () => { fireEvent.click(screen.getByTestId('pending-takes-refresh')); });
    expect(screen.getByTestId('pending-take-outcome').textContent).toContain('could not confirm');
    answers.recording_sessions = p => p.sessionId
      ? { success: false, error: 'READ_FAILED', message: 'Read failed' }
      : ok({ sessions: [{ sid: SID, state: 'stopped' }] });
    await act(async () => { fireEvent.click(screen.getByTestId('pending-takes-refresh')); });
    expect(screen.getByTestId('pending-take-outcome').textContent).toContain('could not confirm');
    expect(calls().filter(([name]) => name === 'recording_session_retire')).toHaveLength(1);
    expect(calls().filter(([name]) => name === 'recording_audio_delete')).toHaveLength(1);
  });

  it('distinguishes a refused deletion from a lost reply and clears the notice on reopen', async () => {
    answers.recording_audio_delete = () => ({ success: false, error: 'APPROVAL_REQUIRED', message: 'Approval unavailable', remediation: { category: 'approval_required' } });
    const view = render(<PendingTakesPanel />);
    fireEvent.click(await screen.findByTestId(`pending-take-discard-${SID}`));
    await act(async () => { fireEvent.click(screen.getByTestId('pending-take-discard-confirm-confirm')); });
    expect(screen.getByTestId('pending-take-outcome').textContent).toContain('did not start');
    expect(screen.queryByTestId(`pending-take-discard-${SID}`)).toBeNull();
    mockOpening = 'two';
    view.rerender(<PendingTakesPanel />);
    await screen.findByTestId(`pending-take-discard-${SID}`);
    expect(screen.queryByTestId('pending-take-outcome')).toBeNull();
  });

  it.each([
    ['approval_denied', 'User declined approval', 'recording_audio_delete', 'did not start'],
    ['approval_required', 'APPROVAL_REQUIRED', 'recording_attach', 'could not confirm'],
    ['approval_denied', 'RPC_TIMEOUT', 'recording_audio_delete', 'could not confirm'],
    ['engine_unreachable', 'APPROVAL_REQUIRED', 'recording_audio_delete', 'could not confirm'],
  ])('classifies %s with %s for %s', async (category, error, action, expected) => {
    answers.recording_audio_delete = () => ({ success: false, action, error, message: 'Failed', remediation: { category } });
    await mounted();
    fireEvent.click(screen.getByTestId(`pending-take-discard-${SID}`));
    await act(async () => { fireEvent.click(screen.getByTestId('pending-take-discard-confirm-confirm')); });
    expect(screen.getByTestId('pending-take-outcome').textContent).toContain(expected);
  });

  it('ignores a deletion reply arriving after reopening', async () => {
    const view = render(<PendingTakesPanel />);
    fireEvent.click(await screen.findByTestId(`pending-take-discard-${SID}`));
    let finish!: (value: unknown) => void;
    const delayed = new Promise<unknown>(resolve => { finish = resolve; });
    mockExecute.mockResolvedValueOnce({ success: true, result: ok({ complete: true }) }).mockImplementationOnce(() => delayed);
    await act(async () => { fireEvent.click(screen.getByTestId('pending-take-discard-confirm-confirm')); });
    expect(calls().at(-1)?.[0]).toBe('recording_audio_delete');
    mockOpening = 'two';
    view.rerender(<PendingTakesPanel />);
    await act(async () => { finish({ success: false, error: 'lost' }); await delayed; });
    expect(screen.queryByTestId('pending-take-outcome')).toBeNull();
    expect(screen.queryByTestId('pending-takes-refusal')).toBeNull();
  });

  it('does not follow a late retirement with deletion after the same project reopens', async () => {
    const view = render(<PendingTakesPanel />);
    fireEvent.click(await screen.findByTestId(`pending-take-discard-${SID}`));
    let finish!: (value: unknown) => void;
    const delayed = new Promise<unknown>(resolve => { finish = resolve; });
    mockExecute.mockImplementationOnce(() => delayed);
    fireEvent.click(screen.getByTestId('pending-take-discard-confirm-confirm'));
    expect(calls().at(-1)?.[0]).toBe('recording_session_retire');
    mockOpening = 'two';
    view.rerender(<PendingTakesPanel />);
    await act(async () => { finish({ success: true, result: ok({ complete: true }) }); await delayed; });
    expect(calls().map(c => c[0])).not.toContain('recording_audio_delete');
    expect(screen.queryByTestId('pending-take-outcome')).toBeNull();
  });

  it('a retire that is not complete deletes nothing and says so', async () => {
    answers.recording_session_retire = () => ok({ complete: false });
    await mounted();
    fireEvent.click(screen.getByTestId(`pending-take-discard-${SID}`));
    await act(async () => {
      fireEvent.click(screen.getByTestId('pending-take-discard-confirm-confirm'));
    });
    expect(calls().map((c) => c[0])).not.toContain('recording_audio_delete');
    expect(screen.getByTestId('pending-takes-refusal').textContent).toContain('not fully discarded');
  });

  it('a refused retire shows its message and deletes nothing', async () => {
    answers.recording_session_retire = () => ({ success: false, message: 'A part is still being added (ATTACH_IN_FLIGHT)', error: 'ATTACH_IN_FLIGHT' });
    await mounted();
    fireEvent.click(screen.getByTestId(`pending-take-discard-${SID}`));
    await act(async () => {
      fireEvent.click(screen.getByTestId('pending-take-discard-confirm-confirm'));
    });
    expect(screen.getByTestId('pending-takes-refusal').textContent).toContain('A part is still being added');
    expect(calls().map((c) => c[0])).not.toContain('recording_audio_delete');
  });

  it('a storeBlocked refusal shows its way out, and Try again resolves with retry', async () => {
    answers.recording_attach = () => ({ success: false, message: 'the recording store is blocked (storeBlocked)', error: 'ATTACH_DEFERRED', details: { why: 'storeBlocked' } });
    answers.recording_store_resolve = () => ok({});
    await mounted();
    fireEvent.click(screen.getByTestId(`pending-take-add-${SID}-2`));
    await act(async () => {
      fireEvent.click(screen.getByTestId('pending-take-add-confirm'));
    });
    expect(screen.getByTestId('pending-takes-refusal').textContent).toContain('the recording store is blocked');
    expect(screen.getByTestId('pending-takes-way-out').textContent).toBe('The recording store is blocked: try again.');
    await act(async () => {
      fireEvent.click(screen.getByTestId('pending-takes-retry'));
    });
    expect(calls()).toContainEqual(['recording_store_resolve', { kind: 'retry' }]);
  });

  it.each([true, false])('a take that could not be copied into the song says why; whether it is offered once more is the engine\'s to say: %s', async (retryable) => {
    const message = 'The take could not be written into the project. It is kept under "Recorded takes".';
    answers.recording_attach = () => ({ success: false, message, error: 'IMPORT_FAILED', remediation: { category: 'engine_unreachable', retryable } });
    await mounted();
    fireEvent.click(screen.getByTestId(`pending-take-add-${SID}-2`));
    fireEvent.change(screen.getByTestId('pending-take-track-select'), { target: { value: 't-pad' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('pending-take-add-confirm'));
    });
    expect(screen.getByTestId('pending-takes-refusal').textContent).toContain(message);
    expect(screen.getByTestId('pending-takes-save-as').textContent).toBe('Save As…');
    if (!retryable) {
      expect(screen.queryByTestId('pending-takes-add-again')).toBeNull();
      return;
    }
    answers.recording_attach = () => ok({ clipId: 'c-9' });
    await act(async () => {
      fireEvent.click(screen.getByTestId('pending-takes-add-again'));
    });
    const same = ['recording_attach', { sessionId: SID, chunkIndex: 2, trackId: 't-pad' }];
    expect(calls().filter(([name]) => name === 'recording_attach')).toEqual([same, same]);
    expect(screen.queryByTestId('pending-takes-refusal')).toBeNull();
  });

  it('a project that takes no more changes: Save As… is the button, and not Try again', async () => {
    answers.recording_attach = () => ({ success: false, message: 'It is kept.', error: 'READ_ONLY', remediation: { retryable: false } });
    await mounted();
    fireEvent.click(screen.getByTestId(`pending-take-add-${SID}-2`));
    await act(async () => {
      fireEvent.click(screen.getByTestId('pending-take-add-confirm'));
    });
    expect(screen.getByTestId('pending-takes-refusal').textContent).toBe('It is kept.Save As…');
    const asked = jest.fn();
    window.addEventListener('project:save-as-shortcut', asked, { once: true });
    fireEvent.click(screen.getByTestId('pending-takes-save-as'));
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('a take of another project is added here too when the musician says so, and not before', async () => {
    answers.recording_attach = (p) => (p.crossProject ? ok({ clipId: 'c-9' }) : { success: false, message: 'Recorded in another project.', error: 'ATTACH_OTHER_PROJECT', remediation: { retryable: false } });
    await mounted();
    fireEvent.click(screen.getByTestId(`pending-take-add-${SID}-2`));
    await act(async () => {
      fireEvent.click(screen.getByTestId('pending-take-add-confirm'));
    });
    expect(screen.getByTestId('pending-takes-refusal').textContent).toBe('Recorded in another project.Add it here too');
    const { trackId } = calls().find(([name]) => name === 'recording_attach')![1] as { trackId: string };
    await act(async () => {
      fireEvent.click(screen.getByTestId('pending-takes-add-again'));
    });
    expect(calls().filter(([name]) => name === 'recording_attach').map(([, params]) => params)).toEqual([
      { sessionId: SID, chunkIndex: 2, trackId }, { sessionId: SID, chunkIndex: 2, trackId, crossProject: true },
    ]);
    expect(screen.queryByTestId('pending-takes-refusal')).toBeNull();
  });

  it('a take that may be on its track already is not offered once more', async () => {
    const message = "The project's disk went away while the take was being added.";
    answers.recording_attach = () => ({ success: false, message, error: 'ATTACH_PENDING', remediation: { category: 'engine_unreachable', retryable: false } });
    await mounted();
    fireEvent.click(screen.getByTestId(`pending-take-add-${SID}-2`));
    await act(async () => {
      fireEvent.click(screen.getByTestId('pending-take-add-confirm'));
    });
    expect(screen.getByTestId('pending-takes-refusal').textContent).toBe(message);
  });

  it('a refused take keeps its words and Try again when the project changes, until it is on its track', async () => {
    const subs = new Map<string, () => void>();
    const w = window as unknown as { electronAPI: { tools: unknown; events?: unknown } };
    w.electronAPI.events = { onDomainEvent: (type: string, cb: () => void) => { subs.set(type, cb); return () => subs.delete(type); } };
    const changed = () => act(async () => { subs.get('core:document-changed')?.(); });
    const { recording_sessions: real } = answers;
    answers.recording_attach = () => ({ success: false, message: 'It is kept.', error: 'IMPORT_FAILED', remediation: { retryable: true } });
    await mounted();
    fireEvent.click(screen.getByTestId(`pending-take-add-${SID}-2`));
    await act(async () => {
      fireEvent.click(screen.getByTestId('pending-take-add-confirm'));
    });
    await changed();
    // Not even a list that can not be read just now hides them.
    answers.recording_sessions = () => ({ success: false, message: 'busy', error: 'X' });
    await changed();
    expect(screen.getByTestId('pending-takes-refusal').textContent).toBe('It is kept.Try againSave As…');
    answers.recording_sessions = (p) => (p.sessionId ? ok({ sid: SID, state: 'stopped', chunks: [{ chunkIndex: 2, attached: true, trackName: 'Pad' }] }) : real(p));
    await changed();
    expect(screen.queryByTestId('pending-takes-refusal')).toBeNull();
    delete w.electronAPI.events;
  });

  it('a project that Studio itself knows takes no more changes: the same words and Save As…, without its path', async () => {
    answers.recording_attach = () => ({ success: false, message: "'recording_attach' refused by the project: The project is read-only: a write failed: rename /a/b.part -> /a/c", error: 'read_only_project' });
    await mounted();
    fireEvent.click(screen.getByTestId(`pending-take-add-${SID}-2`));
    await act(async () => {
      fireEvent.click(screen.getByTestId('pending-take-add-confirm'));
    });
    expect(screen.getByTestId('pending-takes-refusal').textContent).toBe('The take could not be added, because this project takes no more changes. It is kept under "Recorded takes". Save As… keeps everything in a copy, and the take can be added there.Save As…');
  });

  it('a take that is not thrown away because the project can only be read says so without its path', async () => {
    answers.recording_session_retire = () => ({ success: false, message: "'recording_session_retire' refused by the project: The project is read-only: a write failed: rename /a/b.part -> /a/c", error: 'read_only_project' });
    await mounted();
    fireEvent.click(screen.getByTestId(`pending-take-discard-${SID}`));
    await act(async () => {
      fireEvent.click(screen.getByTestId('pending-take-discard-confirm-confirm'));
    });
    expect(screen.getByTestId('pending-takes-refusal').textContent).toMatch(/^This project can only be read just now, so nothing was changed\. [^/]+$/);
  });

  it('a storeFull refusal shows its way out', async () => {
    answers.recording_attach = () => ({ success: false, message: 'the store is full', error: 'RECORDING_REFUSED', details: { why: 'storeFull' } });
    await mounted();
    fireEvent.click(screen.getByTestId(`pending-take-add-${SID}-3`));
    await act(async () => {
      fireEvent.click(screen.getByTestId('pending-take-add-confirm'));
    });
    expect(screen.getByTestId('pending-takes-way-out').textContent).toContain('The recording store is full');
    expect(screen.queryByTestId('pending-takes-retry')).toBeNull();
  });

  it('a refused inventory shows its message', async () => {
    answers.recording_sessions = () => ({ success: false, message: 'no recording store in this core', error: 'REC_STORE_UNAVAILABLE' });
    render(<PendingTakesPanel />);
    expect((await screen.findByTestId('pending-takes-refusal')).textContent).toContain('no recording store in this core');
  });

  it('a take still recording offers no add or discard', async () => {
    const read = answers.recording_sessions;
    answers.recording_sessions = (p) => (p.sessionId ? { ...read(p), changes: { ...read(p).changes, state: 'recording' } } : read(p));
    await mounted();
    expect(screen.getByTestId(`pending-take-${SID}`).textContent).toContain('Still recording');
    expect(screen.queryByTestId(`pending-take-discard-${SID}`)).toBeNull();
    expect(screen.queryByTestId(`pending-take-add-${SID}-2`)).toBeNull();
  });

  it('off a core project (the tools refuse as legacy) it hides', async () => {
    answers.recording_sessions = () => ({ success: false, message: 'works on projects made with the new engine', error: 'UNSUPPORTED_IN_LEGACY_PROJECT' });
    const { container } = render(<PendingTakesPanel />);
    await waitFor(() => expect(mockExecute).toHaveBeenCalled());
    await waitFor(() => expect(container.innerHTML).toBe(''));
  });

  it('switch off: nothing renders and no tool runs', async () => {
    delete (window as unknown as W).__SAS_STORE_RECORDING_LAB__;
    const { container } = render(<PendingTakesPanel />);
    await act(async () => undefined);
    expect(container.innerHTML).toBe('');
    expect(mockExecute).not.toHaveBeenCalled();
  });
});

describe('#575: a first read before the project opened', () => {
  it('re-reads when the project\'s document changes, and the stale refusal goes', async () => {
    const subs = new Map<string, () => void>();
    const w = window as unknown as { electronAPI: { tools: unknown; events?: unknown } };
    w.electronAPI.events = { onDomainEvent: (type: string, cb: () => void) => { subs.set(type, cb); return () => subs.delete(type); } };
    const real = answers.recording_sessions;
    let opened = false;
    answers.recording_sessions = (p) =>
      opened ? real(p) : { success: false, error: 'unsupported_in_core_project', message: 'Recording is coming in the next update. This preview cannot record audio or use the microphone yet.' };
    render(<PendingTakesPanel />);
    expect((await screen.findByTestId('pending-takes-refusal')).textContent).toContain('Recording is coming');
    opened = true;
    await act(async () => { subs.get('core:document-changed')?.(); });
    await screen.findByTestId(`pending-take-${SID}`);
    expect(screen.queryByTestId('pending-takes-refusal')).toBeNull();
    delete w.electronAPI.events;
  });
});

describe('#575: a take that just stopped', () => {
  it('shows without Refresh when recording:stopped arrives', async () => {
    const subs = new Map<string, () => void>();
    const w = window as unknown as { electronAPI: { tools: unknown; events?: unknown } };
    w.electronAPI.events = { onDomainEvent: (type: string, cb: () => void) => { subs.set(type, cb); return () => subs.delete(type); } };
    const real = answers.recording_sessions;
    let recorded = false;
    answers.recording_sessions = (p) => (recorded ? real(p) : ok({ sessions: [], cursor: null }));
    render(<PendingTakesPanel />);
    await waitFor(() => expect(subs.has('recording:stopped')).toBe(true));
    expect(screen.queryByTestId(`pending-take-${SID}`)).toBeNull();
    recorded = true;
    await act(async () => { subs.get('recording:stopped')?.(); });
    await screen.findByTestId(`pending-take-${SID}`);
    delete w.electronAPI.events;
  });

  // The event comes when the stop is accepted; the store finishes the session a moment later.
  function detailReads(): number {
    return calls().filter(([n, p]) => n === 'recording_sessions' && (p as Record<string, unknown>)?.sessionId).length;
  }
  async function stopWhileStillRecording(finishAfterReads: number): Promise<{ fire: () => Promise<void>; done: () => void }> {
    const subs = new Map<string, () => void>();
    const w = window as unknown as { electronAPI: { tools: unknown; events?: unknown } };
    w.electronAPI.events = { onDomainEvent: (type: string, cb: () => void) => { subs.set(type, cb); return () => subs.delete(type); } };
    const real = answers.recording_sessions;
    let afterStop = 0;
    let stopped = false;
    answers.recording_sessions = (p) => {
      const a = real(p);
      if (!p.sessionId || !stopped) return a;
      afterStop += 1;
      return afterStop >= finishAfterReads ? a : ok({ ...a.changes, state: 'recording', chunks: [] });
    };
    render(<PendingTakesPanel />);
    await screen.findByTestId(`pending-take-${SID}`);
    return {
      fire: async () => { stopped = true; await act(async () => { subs.get('recording:stopped')?.(); }); },
      done: () => { delete w.electronAPI.events; },
    };
  }

  it('reads again until the store has finished the take: its parts show, not "Still recording", with no Refresh', async () => {
    jest.useFakeTimers();
    try {
      const t = await stopWhileStillRecording(3);
      await t.fire();
      expect(screen.getByTestId(`pending-take-${SID}`).textContent).toContain('Still recording');
      await act(async () => { await jest.advanceTimersByTimeAsync(2000); });
      expect(screen.getByTestId(`pending-take-${SID}`).textContent).toContain('1 of 3 part(s) on a track');
      const reads = detailReads();
      await act(async () => { await jest.advanceTimersByTimeAsync(5000); });
      expect(detailReads()).toBe(reads); // finished: no more reads
      t.done();
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops reading again after a bounded number of reads if a take never finishes', async () => {
    jest.useFakeTimers();
    try {
      const t = await stopWhileStillRecording(Number.POSITIVE_INFINITY);
      const before = detailReads();
      await t.fire();
      await act(async () => { await jest.advanceTimersByTimeAsync(30_000); });
      expect(detailReads() - before).toBe(10);
      expect(screen.getByTestId(`pending-take-${SID}`).textContent).toContain('Still recording');
      t.done();
    } finally {
      jest.useRealTimers();
    }
  });
});

