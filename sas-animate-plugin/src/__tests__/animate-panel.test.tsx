/**
 * AnimatePanel — draft lifecycle + host push contract:
 *   - empty/no-scene/unsupported states,
 *   - Add menu creates a LOCAL draft (no host call until targeted),
 *   - targeting a draft pushes the full spec after the debounce,
 *   - validation failures surface on the card, spec stays editable,
 *   - remove of a persisted animation calls host.removeAnimation.
 */

import React from 'react';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import type {
  AnimateState,
  PluginHost,
  PluginUIProps,
  SceneTrackSummary,
} from '@signalsandsorcery/plugin-sdk';
import { AnimatePanel } from '../../AnimatePanel';

const TRACKS: SceneTrackSummary[] = [
  { dbId: 't1', name: 'Warm Pad', role: 'pads', hasMidi: true },
  { dbId: 't2', name: 'Kick', role: 'kicks', hasMidi: true },
];

function emptyState(): AnimateState {
  return { animations: [] };
}

interface HostStubs {
  host: PluginHost;
  getAnimateState: jest.Mock;
  setAnimation: jest.Mock;
  removeAnimation: jest.Mock;
}

function makeHost(initial: AnimateState = emptyState()): HostStubs {
  const getAnimateState = jest.fn().mockResolvedValue(initial);
  const setAnimation = jest.fn().mockImplementation(async (_sceneId: string, spec: unknown) => ({
    animations: [
      {
        spec,
        targets: (spec as { targets: string[] }).targets.map((dbId) => ({
          dbId,
          name: TRACKS.find((t) => t.dbId === dbId)?.name ?? dbId,
          missing: false,
        })),
        sources: [],
      },
    ],
  }));
  const removeAnimation = jest.fn().mockResolvedValue(emptyState());
  const host = {
    getAnimateState,
    setAnimation,
    removeAnimation,
    refreshAnimations: jest.fn(),
    listSceneTracks: jest.fn().mockResolvedValue(TRACKS),
  } as unknown as PluginHost;
  return { host, getAnimateState, setAnimation, removeAnimation };
}

function renderPanel(host: PluginHost, activeSceneId: string | null = 'scene-1'): void {
  const props = {
    host,
    activeSceneId,
    isAuthenticated: true,
    isConnected: true,
  } as unknown as PluginUIProps;
  render(<AnimatePanel {...props} />);
}

describe('AnimatePanel', () => {
  it('prompts for a scene when none is active', () => {
    const { host } = makeHost();
    renderPanel(host, null);
    expect(screen.getByText(/Select a scene/)).toBeInTheDocument();
  });

  it('degrades legibly on hosts without the animate surface', () => {
    renderPanel({ listSceneTracks: jest.fn().mockResolvedValue([]) } as unknown as PluginHost);
    expect(screen.getByText(/does not support the animate surface/)).toBeInTheDocument();
  });

  it('shows the empty state and the grouped add menu', async () => {
    const { host, getAnimateState } = makeHost();
    renderPanel(host);
    await waitFor(() => expect(getAnimateState).toHaveBeenCalled());
    expect(screen.getByText(/No animations yet/)).toBeInTheDocument();

    fireEvent.click(screen.getByText('+ Add animation'));
    expect(screen.getByTestId('animate-add-menu')).toBeInTheDocument();
    expect(screen.getByText('Cyclic')).toBeInTheDocument();
    expect(screen.getByText('Lab')).toBeInTheDocument();
    expect(screen.getByText('Pumper')).toBeInTheDocument();
  });

  it('adding creates a local draft; targeting it pushes the full spec', async () => {
    jest.useFakeTimers();
    try {
      const { host, getAnimateState, setAnimation } = makeHost();
      renderPanel(host);
      await act(async () => {
        await Promise.resolve();
      });
      expect(getAnimateState).toHaveBeenCalled();

      fireEvent.click(screen.getByText('+ Add animation'));
      fireEvent.click(screen.getByText('Autopan'));

      // Draft card exists, but nothing was pushed (no targets yet).
      expect(screen.getByTestId('animation-card-autopan')).toBeInTheDocument();
      expect(setAnimation).not.toHaveBeenCalled();

      // Pick a target → debounced push of the complete spec.
      fireEvent.click(screen.getByText('Warm Pad'));
      await act(async () => {
        jest.advanceTimersByTime(200);
        await Promise.resolve();
      });
      expect(setAnimation).toHaveBeenCalledTimes(1);
      const [sceneId, pushed] = setAnimation.mock.calls[0] as [string, { type: string; targets: string[] }];
      expect(sceneId).toBe('scene-1');
      expect(pushed.type).toBe('autopan');
      expect(pushed.targets).toEqual(['t1']);
    } finally {
      jest.useRealTimers();
    }
  });

  it('surfaces a host validation error on the card', async () => {
    jest.useFakeTimers();
    try {
      const { host, setAnimation } = makeHost();
      setAnimation.mockRejectedValue(new Error("'autopan' conflicts with the enabled 'trance-gate'"));
      renderPanel(host);
      await act(async () => {
        await Promise.resolve();
      });

      fireEvent.click(screen.getByText('+ Add animation'));
      fireEvent.click(screen.getByText('Autopan'));
      fireEvent.click(screen.getByText('Warm Pad'));
      await act(async () => {
        jest.advanceTimersByTime(200);
        await Promise.resolve();
      });

      expect(screen.getByText(/conflicts with the enabled 'trance-gate'/)).toBeInTheDocument();
      // Card is still there, editable.
      expect(screen.getByTestId('animation-card-autopan')).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  it('a slider change is written through the Undo step taken when it changed', async () => {
    jest.useFakeTimers();
    try {
      const { host, setAnimation } = makeHost({ animations: [{
        spec: { id: 'a1', type: 'pumper', enabled: true, targets: ['t1'], params: { amount: 0.5, rateQn: 1 } },
        targets: [{ dbId: 't1', name: 'Warm Pad', missing: false }], sources: [],
      }] });
      const steps: Array<jest.Mock> = [];
      (host as unknown as Record<string, unknown>).asOneUndoStep = () => {
        const inStep = jest.fn().mockImplementation(setAnimation.getMockImplementation());
        steps.push(inStep);
        return { ...host, setAnimation: inStep };
      };
      renderPanel(host);
      await act(async () => { await jest.advanceTimersByTimeAsync(0); });
      fireEvent.change(screen.getByLabelText('amount'), { target: { value: '0.7' } });
      fireEvent.change(screen.getByLabelText('amount'), { target: { value: '0.9' } });
      expect(steps).toHaveLength(2);
      await act(async () => { await jest.advanceTimersByTimeAsync(200); });
      expect(setAnimation).not.toHaveBeenCalled();
      expect(steps[0]).not.toHaveBeenCalled();
      expect(steps[1]).toHaveBeenCalledWith('scene-1', expect.objectContaining({ id: 'a1', params: { amount: 0.9, rateQn: 1 } }));
    } finally {
      jest.useRealTimers();
    }
  });

  it('a slider moved while the last change is being saved stays, also in the change after it', async () => {
    jest.useFakeTimers();
    try {
      const { host, setAnimation } = makeHost({ animations: [{
        spec: { id: 'a1', type: 'pumper', enabled: true, targets: ['t1'], params: { amount: 0.5, rateQn: 1 } },
        targets: [{ dbId: 't1', name: 'Warm Pad', missing: false }], sources: [],
      }] });
      const save = setAnimation.getMockImplementation()!;
      let answer = (): void => undefined;
      setAnimation.mockImplementationOnce(async (...args: unknown[]) => {
        await new Promise<void>((done) => { answer = done; });
        return save(...args);
      });
      renderPanel(host);
      await act(async () => { await jest.advanceTimersByTimeAsync(0); });
      const slider = (): HTMLElement => screen.getByLabelText('amount');
      fireEvent.change(slider(), { target: { value: '0.7' } });
      await act(async () => { await jest.advanceTimersByTimeAsync(200); });
      fireEvent.change(slider(), { target: { value: '0.9' } });
      await act(async () => { answer(); await jest.advanceTimersByTimeAsync(0); });
      expect(slider()).toHaveValue('0.9');
      fireEvent.click(screen.getByText('Kick')); // another change of the same animation
      await act(async () => { await jest.advanceTimersByTimeAsync(200); });
      expect(setAnimation).toHaveBeenLastCalledWith('scene-1', expect.objectContaining({ targets: ['t1', 't2'], params: { amount: 0.9, rateQn: 1 } }));
    } finally {
      jest.useRealTimers();
    }
  });

  it('removing a persisted animation calls host.removeAnimation', async () => {
    const persisted: AnimateState = {
      animations: [
        {
          spec: {
            id: 'a1',
            type: 'pumper',
            enabled: true,
            targets: ['t1'],
            params: { amount: 0.6, rateQn: 1 },
          },
          targets: [{ dbId: 't1', name: 'Warm Pad', missing: false }],
          sources: [],
          onsetCount: 16,
        },
      ],
    };
    const { host, removeAnimation } = makeHost(persisted);
    renderPanel(host);
    await waitFor(() => expect(screen.getByTestId('animation-card-pumper')).toBeInTheDocument());
    expect(screen.getByText(/16 triggers/)).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('remove Pumper'));
    await waitFor(() => expect(removeAnimation).toHaveBeenCalledWith('scene-1', 'a1'));
  });

  describe('when the musician goes to another scene', () => {
    const saved = (id: string, type: string): AnimateState => ({
      animations: [{ spec: { id, type, enabled: true, targets: ['t1'], params: {} }, targets: [{ dbId: 't1', name: 'Warm Pad', missing: false }], sources: [] }],
    }) as unknown as AnimateState;
    const page = (host: PluginHost, activeSceneId: string) => <AnimatePanel {...({ host, activeSceneId } as unknown as PluginUIProps)} />;
    const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    it('a slow answer about the last scene is not shown in this one', async () => {
      const { host, getAnimateState } = makeHost();
      let answer!: (s: AnimateState) => void;
      getAnimateState.mockImplementation((scene: string) => scene === 'verse' ? new Promise((r) => { answer = r; }) : Promise.resolve(saved('b', 'autopan')));
      const view = render(page(host, 'verse'));
      view.rerender(page(host, 'chorus'));
      await settle();
      answer(saved('a', 'pumper'));
      await settle();
      expect(screen.getByTestId('animation-card-autopan')).toBeInTheDocument();
      expect(screen.queryByTestId('animation-card-pumper')).toBeNull();
    });

    it('a change made just before is saved where it was made, and not shown here', async () => {
      const { host, getAnimateState, setAnimation } = makeHost();
      getAnimateState.mockImplementation(async (scene: string) => scene === 'verse' ? saved('a', 'pumper') : saved('b', 'autopan'));
      const view = render(page(host, 'verse'));
      await settle();
      fireEvent.click(screen.getByText('Kick'));
      view.rerender(page(host, 'chorus'));
      await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
      expect(setAnimation).toHaveBeenCalledWith('verse', expect.objectContaining({ id: 'a' }));
      expect(screen.getByTestId('animation-card-autopan')).toBeInTheDocument();
      expect(screen.queryByTestId('animation-card-pumper')).toBeNull();
    });
  });

  it('an animation that cannot be removed stays, and says why', async () => {
    const { host, removeAnimation } = makeHost({
      animations: [{ spec: { id: 'a', type: 'autopan', enabled: true, targets: ['t1'], params: {} }, targets: [{ dbId: 't1', name: 'Warm Pad', missing: false }], sources: [] }],
    } as unknown as AnimateState);
    removeAnimation.mockRejectedValue(new Error('the disk is busy'));
    renderPanel(host);
    fireEvent.click(within(await screen.findByTestId('animation-card-autopan')).getByRole('button', { name: /remove/ }));
    await waitFor(() => expect(screen.getByTestId('animation-card-autopan')).toHaveTextContent('the disk is busy'));
  });
});
