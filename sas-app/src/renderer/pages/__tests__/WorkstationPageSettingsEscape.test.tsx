// WorkstationPage-level integration test verifying the real Settings modal
// receives focus on open and closes cleanly on Escape (key/code/keyCode=27)
// without stale initialSection state or listener churn.

import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('../../components/LoopWorkstation', () => ({
  LoopWorkstation: () => <div data-testid="mock-loop-workstation" />,
}));
jest.mock('../../components/ArrangerPanel', () => ({
  ArrangerPanel: () => <div data-testid="mock-arranger-panel" />,
}));
jest.mock('../../components/ConnectionStatus', () => ({
  __esModule: true,
  default: () => <div data-testid="mock-connection-status" />,
}));
jest.mock('../../components/KeyboardShortcuts', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('../../components/ProjectBindingModal', () => ({
  ProjectBindingModal: () => null,
}));
jest.mock('../../components/ProjectSelector', () => ({
  ProjectSelector: () => null,
}));
jest.mock('../../components/AbletonExportProgressBanner', () => ({
  AbletonExportProgressBanner: () => null,
}));
jest.mock('../../components/ProjectSaveProgressModal', () => ({
  ProjectSaveProgressModal: () => null,
}));
jest.mock('../../components/UserSampleImportWizard', () => ({
  UserSampleImportWizard: () => null,
}));
jest.mock('../../components/TokenUsageDisplay', () => ({
  TokenUsageDisplay: () => <div>TokenUsageDisplay</div>,
}));
jest.mock('../../components/PluginManagerPanel', () => ({
  PluginManagerPanel: () => <div>PluginManagerPanel</div>,
}));
jest.mock('../../components/Settings/SampleLibrarySection', () => ({
  SampleLibrarySection: () => <div>SampleLibrarySection</div>,
}));
jest.mock('../../components/PreviewLimitationsSection', () => ({
  PreviewLimitationsSection: () => <div>PreviewLimitationsSection</div>,
}));
jest.mock('../../contexts/DeckContext', () => ({
  DeckProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
const mockRefresh = jest.fn(async () => undefined);
let mockBound: { projectId: string; bindingRevision?: string } | null = null;
jest.mock('../../contexts/BindingContext', () => ({
  useBinding: () => ({
    boundProject: mockBound,
    refreshState: mockRefresh,
    state: 'BOUND_CONNECTED',
    currentProject: { id: 'p1', name: 'Demo', projectPath: '' },
    isChecking: false,
    isBound: true,
    showBindingModal: false,
    closeProject: jest.fn(),
    refreshBinding: jest.fn(),
    openProject: jest.fn(),
    openProjectFile: jest.fn(),
    createProject: jest.fn(),
    saveProjectAs: jest.fn(),
  }),
}));
jest.mock('../../orchestration/UIOrchestrator', () => ({
  UIOrchestratorProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock('../../components/DeckRows', () => ({
  DeckRows: () => null,
}));
jest.mock('../../components/arranger/ArrangementPane', () => ({
  ArrangementPane: () => null,
}));
jest.mock('../../hooks/useArcaneBackgrounds', () => ({
  useArcaneBackgrounds: () => ({ getBackgroundStyle: () => ({}) }),
}));
jest.mock('../../hooks/useKeyboardShortcuts', () => ({
  useKeyboardShortcuts: () => {},
}));
jest.mock('../../store/hooks', () => ({
  useAppSelector: (sel: (s: unknown) => unknown) =>
    sel({
      auth: { clerkUser: null, isAuthenticating: false, showSignupGate: false, isReauth: false },
    }),
  useAppDispatch: () => jest.fn(),
}));

import WorkstationPage from '../WorkstationPage';

describe('WorkstationPage Settings modal Escape integration', () => {
  const originalToast = Object.getOwnPropertyDescriptor(window, 'toast');
  const toast = { success: jest.fn(), error: jest.fn(), warning: jest.fn() };
  const origElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;

  beforeEach(() => {
    mockRefresh.mockClear();
    Object.values(toast).forEach(fn => fn.mockClear());
    Object.defineProperty(window, 'toast', { value: toast, configurable: true });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      __isBrowserShim: true,
      store: { get: async () => ({}), set: async () => {} },
      logging: { isEnabled: async () => false, getPath: async () => '' },
      undo: { canUndo: async () => false, canRedo: async () => false },
      editMenu: { onCommand: () => () => {} },
      document: { onDirtyChanged: () => () => {} },
      analytics: { signupGateShown: async () => {}, signupBrowserAbandoned: async () => {} },
    };
  });

  afterEach(() => {
    mockBound = null;
    if (originalToast) Object.defineProperty(window, 'toast', originalToast);
    else Reflect.deleteProperty(window, 'toast');
    if (origElectronApi === undefined) {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    } else {
      (window as unknown as { electronAPI?: unknown }).electronAPI = origElectronApi;
    }
    jest.restoreAllMocks();
  });

  it.each(['edit', 'clean', 'seed', 'read failed', 'during registration'])(
    'the visible unsaved indicator follows the latest document notification: %s', async scenario => {
      const projectId = 'core:A';
      mockBound = { projectId, bindingRevision: 'r1' };
      type Update = { projectId: string; dirty: boolean };
      type Listener = (state: Update) => void;
      const listeners = new Set<Listener>();
      const detached: Listener[] = [];
      const reads: Array<{ resolve: Listener; reject: (reason: Error) => void }> = [];
      const push = (dirty: boolean) => listeners.forEach(listener => listener({ projectId, dirty }));
      Object.assign(window.electronAPI, { document: {
        getDirtyState: () => new Promise<Update>((resolve, reject) => {
          reads.push({ resolve, reject });
          if (scenario === 'during registration') push(true);
        }),
        onDirtyChanged: (listener: Listener) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); detached.push(listener); };
        },
      } });
      const view = render(<React.StrictMode><WorkstationPage /></React.StrictMode>);
      const indicator = () => screen.queryByTitle(/^Unsaved changes/);
      expect(listeners.size).toBe(1);
      expect(reads.length).toBeGreaterThan(0);
      const latest = reads.pop()!;
      if (scenario === 'edit' || scenario === 'clean') act(() => { push(scenario === 'edit'); });
      await act(async () => {
        if (scenario === 'read failed') latest.reject(new Error('bridge unavailable'));
        else latest.resolve({ projectId, dirty: scenario === 'clean' || scenario === 'seed' });
      });
      if (scenario === 'read failed') act(() => { push(true); });
      const expected = scenario !== 'clean';
      expect(Boolean(indicator())).toBe(expected);
      await act(async () => {
        for (const read of reads) read.resolve({ projectId, dirty: !expected });
        for (const stale of detached) stale({ projectId, dirty: !expected });
      });
      expect(Boolean(indicator())).toBe(expected);
      act(() => { push(!expected); });
      expect(Boolean(indicator())).toBe(!expected);
      view.unmount();
      expect(listeners.size).toBe(0);
    }
  );

  it.each(['failed', 'cancelled', 'rejected'])('reconciles a %s open shortcut without a false success', async mode => {
    const error = mode === 'cancelled' ? 'Open cancelled' : 'Replacement and restore failed';
    const openProjectFile = jest.fn(async () => {
      if (mode === 'rejected') throw new Error(error);
      return { success: false, error };
    });
    Object.assign(window.electronAPI, { __isBrowserShim: false, binding: { openProjectFile } });
    render(<WorkstationPage />);
    mockRefresh.mockClear();
    await act(async () => { window.dispatchEvent(new Event('project:open-shortcut')); });
    expect(openProjectFile).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
    if (mode === 'cancelled') {
      expect(toast.error).not.toHaveBeenCalled();
      expect(mockRefresh).not.toHaveBeenCalled();
    } else {
      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(toast.error).toHaveBeenCalledWith('Open Failed', error, 0); // until it is closed: it may say what to do
      expect(mockRefresh).toHaveBeenCalledWith({ quiet: true });
    }
  });

  it('both shortcuts use the displayed revision after a same-path reopen and detach on unmount', async () => {
    const save = jest.fn(async () => ({ success: true }));
    const saveAs = jest.fn(async () => ({ success: true }));
    Object.assign(window.electronAPI, { binding: { saveProject: save, saveProjectAs: saveAs } });
    const send = async () => {
      for (const name of ['project:save-shortcut', 'project:save-as-shortcut']) {
        await act(async () => { window.dispatchEvent(new Event(name)); });
      }
    };
    const id = 'core:/test/A.sasproject';
    const page = () => <React.StrictMode><WorkstationPage /></React.StrictMode>;
    mockBound = { projectId: id, bindingRevision: 'r1' };
    const view = render(page());
    await send();
    mockBound = { projectId: id, bindingRevision: 'r2' };
    view.rerender(page());
    await send();
    mockBound = { projectId: id };
    view.rerender(page());
    await send();
    view.unmount();
    await send();
    for (const fn of [save, saveAs]) expect(fn.mock.calls).toEqual([[id, 'r1'], [id, 'r2'], [id]]);
  });

  it.each(['save', 'save-as'])('ignores late %s replies after reopening the same path and releases the gesture', async gesture => {
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    const action = jest.fn(() => pending);
    Object.assign(window.electronAPI, { binding: { saveProject: action, saveProjectAs: action } });
    mockBound = { projectId: 'core:A', bindingRevision: 'r1' };
    const view = render(<WorkstationPage />);
    const send = () => { window.dispatchEvent(new Event('project:' + gesture + '-shortcut')); };
    act(send);
    mockBound = { projectId: 'core:A', bindingRevision: 'r2' };
    view.rerender(<WorkstationPage />);
    await act(async () => { finish({ success: true, filePath: 'old', engineSaveWarning: 'old' }); });
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
    await act(async () => { send(); });
    expect(action).toHaveBeenLastCalledWith('core:A', 'r2');
  });

  it('keeps Save As cancellation quiet and recognizes the adopted destination', async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    const saveAs = jest.fn(async (): Promise<unknown> => pending)
      .mockResolvedValueOnce({ success: false, cancelled: true, error: 'Save As cancelled' });
    Object.assign(window.electronAPI, { binding: { saveProjectAs: saveAs } });
    mockBound = { projectId: 'core:A', bindingRevision: 'r1' };
    const view = render(<WorkstationPage />);
    const send = () => { window.dispatchEvent(new Event('project:save-as-shortcut')); };
    await act(async () => { send(); });
    expect(toast.error).not.toHaveBeenCalled();
    act(send);
    mockBound = { projectId: 'core:B', bindingRevision: 'r2' };
    view.rerender(<WorkstationPage />);
    await act(async () => { finish({ success: true, filePath: 'B', projectId: 'core:B', bindingRevision: 'r2' }); });
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith('Project Saved', 'Saved to B');
  });

  it('says so when Save As replaced the project that was at the name', async () => {
    const saveAs = jest.fn(async (): Promise<unknown> => ({ success: true, filePath: 'B', projectId: 'core:A', bindingRevision: 'r1', replaced: true }));
    Object.assign(window.electronAPI, { binding: { saveProjectAs: saveAs } });
    mockBound = { projectId: 'core:A', bindingRevision: 'r1' };
    render(<WorkstationPage />);
    await act(async () => { window.dispatchEvent(new Event('project:save-as-shortcut')); });
    expect(toast.success).toHaveBeenLastCalledWith('Project Saved', 'Saved to B, replacing the project that was there');
  });

  it('focuses Settings dialog on open and closes on window/document/CDP Escape', async () => {
    render(<WorkstationPage />);

    const openBtn = await screen.findByRole('button', { name: /^Settings$/i });
    fireEvent.click(openBtn);

    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    expect(dialog).toBeTruthy();
    expect(document.activeElement).toBe(dialog);

    // CDP-style Escape on window
    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape', keyCode: 27 });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull();
    });

    // Reopen and close via keyCode-27 Escape on document
    fireEvent.click(openBtn);
    await screen.findByRole('dialog', { name: 'Settings' });
    fireEvent.keyDown(document, { key: '', code: 'Escape', keyCode: 27 });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull();
    });
  });
});
