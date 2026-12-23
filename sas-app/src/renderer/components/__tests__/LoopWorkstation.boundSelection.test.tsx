import React from 'react';
import { act, render, fireEvent } from '@testing-library/react';
import { LoopWorkstation } from '../LoopWorkstation';
import { useConnection } from '../../contexts/ConnectionContext';
import { ToastProvider } from '../../contexts/ToastContext';
import { ToastContainer } from '../ToastContainer';
import { DeckProvider } from '../../contexts/DeckContext';
import { LoopProjectService } from '../../../music-engine/services/loop-project-service';
import { createLoopProject, createScene } from '../../../music-engine/models/LoopProject';

// The app mounts BindingProvider above the workstation. Keep this isolated
// component fixture independent of the main process binding poll.
let mockRevision = 'binding-1';
jest.mock('../../contexts/BindingContext', () => ({
  useBinding: () => ({ boundProject: { kind: 'core', projectId: 'same', bindingRevision: mockRevision } }),
}));

jest.mock('../../contexts/ConnectionContext');
jest.mock('../../contexts/EngineContext', () => ({
  useEngine: jest.fn(() => ({
    setTrackMute: jest.fn(),
    setTrackSolo: jest.fn(),
    setTrackVolume: jest.fn(),
    setTrackPan: jest.fn(),
    playDeck: jest.fn(),
    stopDeck: jest.fn(),
    stopAllDecks: jest.fn(),
    setDeckBPM: jest.fn(),
    refreshState: jest.fn(),
    getTrackState: jest.fn(),
    getDeckState: jest.fn(),
  })),
  useTrackState: jest.fn(() => undefined),
  useAnyTrackSoloed: jest.fn(() => false),
  useDeckState: jest.fn(() => undefined),
}));

jest.mock('../../store/hooks', () => ({
  useAppSelector: jest.fn(() => ({
    features: {},
    auth: { providerConfig: null },
  })),
  useAppDispatch: jest.fn(() => jest.fn()),
}));
jest.mock('../../services/apiKeyValidator', () => ({ APIKeyValidator: jest.fn() }));

jest.mock('../../contexts/AudioRoutingContext', () => ({
  useAudioRouting: jest.fn(() => ({
    config: {
      mode: 'solo',
      outputDeviceId: null,
      leftDeckAssignment: 'main',
      rightDeckAssignment: 'cue',
      transitionDeckAssignment: 'main',
      soloOutputPair: { left: 0, right: 1 },
      cueOutputPair: { left: 0, right: 1 },
      masterOutputPair: { left: 2, right: 3 },
    },
    isLoading: false,
    error: null,
    deviceCapabilities: null,
    isSoloMode: true,
    setMode: jest.fn(),
    setOutputDevice: jest.fn(),
    toggleDeckBus: jest.fn(),
    setDeckAssignment: jest.fn(),
    setSoloOutputPair: jest.fn(),
    setChannelPairs: jest.fn(),
    refreshDeviceCapabilities: jest.fn(),
  })),
  AudioRoutingProvider: ({ children }: { children: React.ReactNode }) => children,
}));


it.each(['selection', 'selection reopen', 'confirm', 'delete', 'duplicate', 'delete reload', 'duplicate reload',
  'rename', 'rename failure', 'rename reopen', 'rename keyboard', 'rename edited', 'rename double', 'rename early refusal'])(
  'guards bound workstation scene operations through confirmation and reopen (%s)', async mode => {
  mockRevision = 'binding-1';
  jest.useFakeTimers();
  const prior = window.IntersectionObserver;
  const original = Object.getOwnPropertyDescriptor(window, 'electronAPI');
  window.IntersectionObserver = jest.fn().mockImplementation(() => ({
    observe: jest.fn(), unobserve: jest.fn(), disconnect: jest.fn(),
  }));
  (useConnection as jest.Mock).mockReturnValue({
    isAllSystemsConnected: true, triggerConnectionFlash: jest.fn(), connectionStatus: { bridge: 'connected' },
    surgeStatus: { installed: true, loadable: true }, apiKeyStatus: 'valid',
  });
  const project = createLoopProject('Fixture');
  const first = project.scenes[0];
  const second = createScene('Second', 1, project.id, project.scenes);
  project.scenes.push(second);
  const save = jest.fn();
  const reload = jest.fn().mockResolvedValue(undefined);
  const seed = jest.spyOn(LoopProjectService.prototype, 'getProject').mockImplementation(function (this: LoopProjectService) {
    Object.assign(this, { currentProject: project, scheduleAutoSave: save, reloadTracks: reload });
    return project;
  });
  const pending: Array<(ok: boolean) => void> = [];
  const activate = jest.fn(() => new Promise<boolean>(resolve => pending.push(resolve)));
  let finish!: (result: unknown) => void;
  const mutate = jest.fn(() => new Promise<unknown>(resolve => { finish = resolve; }));
  let renamed!: (result: { success: boolean }) => void;
  const rename = jest.fn(() => new Promise<{ success: boolean }>(resolve => { renamed = resolve; }));
  const write = jest.fn().mockResolvedValue({ success: true });
  const play = jest.fn().mockResolvedValue({ success: true });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    projectBinding: { switchActiveScene: activate, deleteScene: mutate, duplicateScene: mutate },
    loopProject: { updateSceneDisplayName: rename },
    deck: { play, setActiveScene: write, list: jest.fn().mockResolvedValue({ success: false }),
      onPhaseUpdate: jest.fn(), onLoopBoundary: jest.fn() },
    transition: { list: jest.fn().mockResolvedValue({ success: true, transitions: [] }) },
    pluginManager: { list: jest.fn().mockResolvedValue([]) },
    pluginHost: { invoke: jest.fn().mockResolvedValue([]), subscribe: jest.fn().mockReturnValue(() => {}) },
  } });
  try {
    const workstation = () => <ToastProvider><ToastContainer /><DeckProvider playbackOwner={75}>
      <LoopWorkstation deckId="left" />
    </DeckProvider></ToastProvider>;
    const view = render(workstation());
    const row = (id: string) => view.container.querySelector('[data-scene-id="' + id + '"]')!;
    await act(async () => { jest.advanceTimersByTime(200); });
    const header = view.getByTestId('accordion-header-scenes');
    if (header.getAttribute('aria-expanded') !== 'true') fireEvent.click(header);
    expect(row(first.id).getAttribute('aria-selected')).toBe('true');
    write.mockClear();
    save.mockClear();
    if (mode.startsWith('rename')) {
      const field = row(first.id).querySelector<HTMLInputElement>('input[placeholder="Scene Name"]')!;
      const button = view.getByTestId('vertical-scene-nav-duplicate-btn');
      fireEvent.focus(field);
      fireEvent.change(field, { target: { value: 'Final Z' } });
      if (mode !== 'rename keyboard') fireEvent.blur(field);
      if (mode === 'rename early refusal') {
        await act(async () => { renamed({ success: false }); });
        fireEvent.click(button);
        expect(rename).toHaveBeenCalledTimes(1);
        expect(mutate).not.toHaveBeenCalled();
        expect(field.value).toBe('Final Z');
        fireEvent.focus(field);
        fireEvent.blur(field);
        expect(rename).toHaveBeenCalledTimes(2);
        await act(async () => { renamed({ success: true }); });
        fireEvent.click(button);
        expect(mutate).toHaveBeenCalledTimes(1);
        await act(async () => { finish({ success: false, error: 'fixture stop' }); });
        view.unmount();
        return;
      }
      fireEvent.click(button);
      if (mode === 'rename double') fireEvent.click(button);
      expect(rename).toHaveBeenCalledTimes(1);
      expect(rename).toHaveBeenCalledWith(first.id, 'Final Z');
      expect(mutate).not.toHaveBeenCalled();
      if (mode === 'rename reopen') {
        mockRevision = 'binding-2';
        await act(async () => { view.rerender(workstation()); });
      }
      if (mode === 'rename edited') fireEvent.change(field, { target: { value: 'Different draft' } });
      await act(async () => { renamed({ success: mode !== 'rename failure' }); });
      if (['rename', 'rename keyboard', 'rename double'].includes(mode)) {
        expect(mutate).toHaveBeenCalledTimes(1);
        expect(mutate).toHaveBeenCalledWith(first.id);
        await act(async () => { finish({ success: false, error: 'fixture stop' }); });
      } else {
        expect(mutate).not.toHaveBeenCalled();
        if (mode === 'rename failure') expect(field.value).toBe('Final Z');
        if (mode === 'rename edited') expect(field.value).toBe('Different draft');
      }
      view.unmount();
      return;
    }
    if (!mode.startsWith('selection')) {
      const duplicate = mode.startsWith('duplicate');
      fireEvent.click(view.getByTestId(duplicate ? 'vertical-scene-nav-duplicate-btn' : 'vertical-scene-nav-delete-btn'));
      if (!duplicate) {
        expect(view.getByTestId('scene-delete-confirm-modal')).toBeTruthy();
        if (mode !== 'confirm') fireEvent.click(view.getByTestId('scene-delete-confirm-confirm'));
      }
      const reply = { success: true, newActiveSceneId: second.id, dbScene: { id: second.id } };
      let complete!: () => void;
      if (mode.endsWith('reload')) {
        reload.mockImplementationOnce(() => new Promise<void>(resolve => { complete = resolve; }));
        await act(async () => { finish(reply); });
      }
      mockRevision = 'binding-2';
      await act(async () => { view.rerender(workstation()); });
      reload.mockClear();
      if (mode === 'confirm') {
        expect(view.queryByTestId('scene-delete-confirm-modal')).toBeNull();
        expect(mutate).not.toHaveBeenCalled();
      } else {
        expect(mutate).toHaveBeenCalledTimes(1);
        await act(async () => { if (complete) complete(); else finish(reply); });
        expect(reload).not.toHaveBeenCalled();
        expect(activate).not.toHaveBeenCalled();
        expect(play).not.toHaveBeenCalled();
      }
      view.unmount();
      return;
    }
    fireEvent.click(row(second.id));
    expect(activate).toHaveBeenCalledWith(second.id, 75);
    await act(async () => { jest.advanceTimersByTime(200); });
    expect(write).not.toHaveBeenCalled();
    if (mode === 'selection reopen') {
      mockRevision = 'binding-2';
      await act(async () => { view.rerender(workstation()); });
      await act(async () => { pending[0](true); });
      expect(view.getByText(/Choose the scene again/)).toBeTruthy();
      view.unmount();
      return;
    }
    await act(async () => { pending[0](false); });
    expect(view.getByRole('alert').textContent).toContain('Scene change failed');
    expect(row(first.id).getAttribute('aria-selected')).toBe('true');
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(row(second.id));
    fireEvent.click(row(second.id));
    expect(activate).toHaveBeenCalledTimes(3);
    await act(async () => { pending[2](true); });
    await act(async () => { pending[1](false); });
    await act(async () => { jest.advanceTimersByTime(300); });
    expect(project.activeSceneId).toBe(second.id);
    if (header.getAttribute('aria-expanded') !== 'true') fireEvent.click(header);
    expect(row(second.id).getAttribute('aria-selected')).toBe('true');
    expect(view.getAllByRole('alert')).toHaveLength(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
    view.unmount();
  } finally {
    seed.mockRestore();
    window.IntersectionObserver = prior;
    if (original) Object.defineProperty(window, 'electronAPI', original);
    else Reflect.deleteProperty(window, 'electronAPI');
    jest.useRealTimers();
  }
});
