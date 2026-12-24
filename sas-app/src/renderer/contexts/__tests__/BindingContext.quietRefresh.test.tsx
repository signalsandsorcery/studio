/**
 * @jest-environment jsdom
 *
 * S-222 (D-094): the 30 s binding health refresh used to re-render every consumer — the whole
 * workstation — twice a minute even when nothing changed (a fresh boundProject object, a loading
 * toggle, an unmemoized context value). Unchanged data now keeps the context value; a real change
 * still renders.
 */
import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { BindingProvider, sameBoundProject, useBinding } from '../BindingContext';

jest.mock('../ConnectionContext', () => ({ useConnection: () => ({ isAllSystemsConnected: true }) }));

const project = { projectId: 'p1', projectName: 'yapyap', path: '/x.sasproject', documentId: 'd1' };
const mockGetState = jest.fn();

beforeAll(() => {
  (global.window as unknown as Record<string, unknown>).electronAPI = {
    binding: { getState: mockGetState, bind: jest.fn(), unbind: jest.fn(), launchProject: jest.fn() },
  };
});

let renders = 0;
let binding: ReturnType<typeof useBinding>;
function Consumer(): React.ReactElement {
  binding = useBinding();
  const { boundProject } = binding;
  renders += 1;
  return <span data-testid="name" data-revision={boundProject?.bindingRevision}>{boundProject?.projectName ?? 'none'}</span>;
}

const stateWith = (name: string): Record<string, unknown> => ({
  success: true,
  state: 'BOUND',
  boundProject: { ...project, projectName: name },
  engineConnected: true,
  canOperate: true,
  requiredAction: 'none',
});

describe('sameBoundProject', () => {
  it('distinguishes reopens when both stable IDs are unchanged', () => {
    expect(sameBoundProject({ ...project, playbackOwner: 1 }, { ...project, playbackOwner: 2 })).toBe(false);
  });
  it('equal field by field; any moved field, or bound ⇄ unbound, is a change', () => {
    expect(sameBoundProject(project, { ...project })).toBe(true);
    expect(sameBoundProject(null, null)).toBe(true);
    expect(sameBoundProject(project, { ...project, projectName: 'yapyap 2' })).toBe(false);
    expect(sameBoundProject(project, { ...project, path: '/y.sasproject' })).toBe(false);
    expect(sameBoundProject(project, null)).toBe(false);
  });
});

describe('a project switch this window did not ask for', () => {
  it('re-reads the binding at once on project:switched (a headless Save As) and on project:closed, and stops listening on unmount', async () => {
    const listeners = new Map<string, Set<() => void>>();
    const api = (global.window as unknown as { electronAPI: Record<string, unknown> }).electronAPI;
    api.events = {
      onDomainEvent: (type: string, cb: () => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(cb);
        return () => { listeners.get(type)!.delete(cb); };
      },
    };
    try {
      mockGetState.mockReset();
      mockGetState.mockResolvedValue(stateWith('Work'));
      const view = render(<BindingProvider><Consumer /></BindingProvider>);
      await waitFor(() => expect(binding.boundProject?.projectName).toBe('Work'));
      mockGetState.mockResolvedValue(stateWith('Night Train'));
      expect(listeners.get('project:switched')?.size).toBe(1);
      await act(async () => { for (const cb of listeners.get('project:switched')!) cb(); });
      await waitFor(() => expect(screen.getByTestId('name').textContent).toBe('Night Train'));
      // Closed by a command: the page shows no song any more, without waiting for the next health poll.
      mockGetState.mockResolvedValue({ success: true, state: 'UNBOUND', boundProject: null, engineConnected: true, canOperate: false, requiredAction: 'select_project' });
      await act(async () => { listeners.get('project:closed')?.forEach((cb) => cb()); });
      await waitFor(() => expect([binding.boundProject, binding.canOperate]).toEqual([null, false]));
      view.unmount();
      expect([listeners.get('project:switched')?.size, listeners.get('project:closed')?.size]).toEqual([0, 0]);
    } finally {
      delete api.events;
    }
  });
});

describe('the 30 s health refresh', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    renders = 0;
    mockGetState.mockReset();
    mockGetState.mockResolvedValue(stateWith('yapyap'));
  });
  afterEach(() => jest.useRealTimers());

  it.each(['success', 'error', 'reject'])('ignores a stale quiet %s after a newer foreground refresh', async outcome => {
    render(<BindingProvider><Consumer /></BindingProvider>);
    await waitFor(() => expect(binding.boundProject?.projectName).toBe('yapyap'));
    let finish!: () => void;
    mockGetState.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => {
        if (outcome === 'reject') reject(new Error('old read'));
        else resolve(outcome === 'success' ? stateWith('old') : { success: false, error: 'old read' });
      };
    }));
    let stale!: Promise<void>;
    act(() => { stale = binding.refreshState({ quiet: true }); });
    mockGetState.mockResolvedValue(stateWith('current'));
    await act(async () => { await binding.refreshState(); });
    await act(async () => { finish(); await stale; });
    expect(binding.boundProject?.projectName).toBe('current');
    expect(binding.error).toBeNull();
    expect(binding.isLoading).toBe(false);
  });

  it('a later quiet read owns data but does not end or strand foreground loading', async () => {
    render(<BindingProvider><Consumer /></BindingProvider>);
    await waitFor(() => expect(binding.boundProject?.projectName).toBe('yapyap'));
    let finish!: () => void;
    mockGetState.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve(stateWith('old'));
    }));
    let old!: Promise<void>;
    act(() => { old = binding.refreshState(); });
    mockGetState.mockResolvedValue(stateWith('new'));
    await act(async () => { await binding.refreshState({ quiet: true }); });
    expect(binding.isLoading).toBe(true);
    await act(async () => { finish(); await old; });
    expect(binding.isLoading).toBe(false);
    expect(binding.boundProject?.projectName).toBe('new');
  });

  it('publishes a quiet same-path reopen even if only its binding revision changed', async () => {
    const reply = (bindingRevision: string) => ({
      ...stateWith('yapyap'), boundProject: { ...project, kind: 'core', bindingRevision },
    });
    mockGetState.mockResolvedValue(reply('r1'));
    render(<BindingProvider><Consumer /></BindingProvider>);
    await waitFor(() => expect(screen.getByTestId('name').getAttribute('data-revision')).toBe('r1'));
    mockGetState.mockResolvedValue(reply('r2'));
    await act(async () => { jest.advanceTimersByTime(30_000); });
    expect(screen.getByTestId('name').getAttribute('data-revision')).toBe('r2');
  });

  it.each(['success', 'unbound', 'refusal', 'rejection'])('ignores stale %s after a same-ID reopen', async old => {
    let binding!: ReturnType<typeof useBinding>;
    const Probe = () => { binding = useBinding(); return null; };
    const owner = (id: number) => ({
      ...stateWith('yapyap'), boundProject: { ...project, kind: 'core', playbackOwner: id }
    });
    mockGetState.mockResolvedValue(owner(1));
    render(<BindingProvider><Probe /></BindingProvider>);
    await waitFor(() => expect(binding.boundProject?.playbackOwner).toBe(1));
    let resolve!: (r: unknown) => void;
    let reject!: (e: Error) => void;
    const pending = new Promise((ok, fail) => { resolve = ok; reject = fail; });
    mockGetState.mockReturnValueOnce(pending).mockResolvedValueOnce(owner(2));
    let first!: Promise<void>;
    act(() => { first = binding.refreshState({ quiet: true }); });
    await act(async () => { await binding.refreshState(); });
    expect(binding.boundProject?.playbackOwner).toBe(2);
    await act(async () => {
      if (old === 'rejection') reject(new Error('obsolete failure'));
      else if (old === 'refusal') resolve({ success: false, error: 'obsolete refusal' });
      else if (old === 'unbound') resolve({ success: true, state: 'UNBOUND', boundProject: null });
      else resolve(owner(1));
      await first;
    });
    expect(binding.error).toBeNull();
    expect(binding.boundProject?.playbackOwner).toBe(2);
    expect(binding.canOperate).toBe(true);
    expect(binding.isLoading).toBe(false);
  });

  it.each([true, false])('a superseded foreground completion cannot clear newer loading or replace current error, quiet=%s', async quiet => {
    let binding!: ReturnType<typeof useBinding>;
    const Probe = () => { binding = useBinding(); return null; };
    render(<BindingProvider><Probe /></BindingProvider>);
    await waitFor(() => expect(binding.isLoading).toBe(false));
    let resolveOld!: (r: unknown) => void;
    let resolveNew!: (r: unknown) => void;
    mockGetState.mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }))
      .mockReturnValueOnce(new Promise(resolve => { resolveNew = resolve; }));
    let one!: Promise<void>;
    let two!: Promise<void>;
    act(() => { one = binding.refreshState(); two = binding.refreshState({ quiet }); });
    await act(async () => { resolveOld(stateWith('stale')); await one; });
    expect(binding.isLoading).toBe(true);
    expect(binding.boundProject?.projectName).toBe('yapyap');
    await act(async () => { resolveNew({success: false, error: 'current refusal'}); await two; });
    expect(binding.error).toBe('current refusal');
    expect(binding.isLoading).toBe(false);
  });

  it('unchanged data: no consumer re-render; a real change still renders', async () => {
    render(
      <BindingProvider>
        <Consumer />
      </BindingProvider>
    );
    await waitFor(() => expect(screen.getByTestId('name').textContent).toBe('yapyap'));
    await act(async () => {
      await Promise.resolve();
    });
    const settled = renders;

    await act(async () => {
      jest.advanceTimersByTime(30_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockGetState.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(renders).toBe(settled); // same project, same engine project: nothing re-rendered

    mockGetState.mockResolvedValue(stateWith('yapyap renamed'));
    await act(async () => {
      jest.advanceTimersByTime(30_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId('name').textContent).toBe('yapyap renamed');
  });
});
