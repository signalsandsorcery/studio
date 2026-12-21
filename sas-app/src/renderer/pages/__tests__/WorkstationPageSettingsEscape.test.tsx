// WorkstationPage-level integration test verifying the real Settings modal
// receives focus on open and closes cleanly on Escape (key/code/keyCode=27)
// without stale initialSection state or listener churn.

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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
jest.mock('../../contexts/BindingContext', () => ({
  useBinding: () => ({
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
jest.mock('../../hooks/useDocumentDirty', () => ({
  useDocumentDirty: () => ({ isDirty: false }),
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
  const origElectronApi = (window as unknown as { electronAPI?: unknown }).electronAPI;

  beforeEach(() => {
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
    if (origElectronApi === undefined) {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    } else {
      (window as unknown as { electronAPI?: unknown }).electronAPI = origElectronApi;
    }
    jest.restoreAllMocks();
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
