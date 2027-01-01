import { describe, it, expect } from '@jest/globals';
import { renderHook, act } from '@testing-library/react';
import { useSceneState } from '../../../../../sas-plugin-sdk/src/hooks/useSceneState';

describe('useSceneState', () => {
  it('returns initialValue for a new scene', () => {
    const { result } = renderHook(() => useSceneState('scene-A', 0));
    expect(result.current[0]).toBe(0);
  });

  it('setForCurrentScene updates current scene value', () => {
    const { result } = renderHook(() => useSceneState('scene-A', 0));
    act(() => {
      result.current[1](42);
    });
    expect(result.current[0]).toBe(42);
  });

  it('preserves state when switching scenes and switching back', () => {
    let sceneId = 'scene-A';
    const { result, rerender } = renderHook(() => useSceneState(sceneId, 0));

    // Set value for scene A
    act(() => { result.current[1](10); });
    expect(result.current[0]).toBe(10);

    // Switch to scene B — should see initialValue
    sceneId = 'scene-B';
    rerender();
    expect(result.current[0]).toBe(0);

    // Set value for scene B
    act(() => { result.current[1](20); });
    expect(result.current[0]).toBe(20);

    // Switch back to scene A — value preserved
    sceneId = 'scene-A';
    rerender();
    expect(result.current[0]).toBe(10);

    // Scene B still preserved
    sceneId = 'scene-B';
    rerender();
    expect(result.current[0]).toBe(20);
  });

  it('setForScene targets a specific scene regardless of current scene', () => {
    let sceneId = 'scene-B';
    const { result, rerender } = renderHook(() => useSceneState(sceneId, ''));

    // While on scene B, update scene A
    act(() => {
      result.current[2]('scene-A', 'hello from B');
    });

    // Scene B unchanged
    expect(result.current[0]).toBe('');

    // Switch to scene A — value was set
    sceneId = 'scene-A';
    rerender();
    expect(result.current[0]).toBe('hello from B');
  });

  it('functional updater works with setForCurrentScene', () => {
    const { result } = renderHook(() => useSceneState('scene-A', 0));
    act(() => { result.current[1](1); });
    act(() => { result.current[1]((prev: number) => prev + 10); });
    expect(result.current[0]).toBe(11);
  });

  it('functional updater works with setForScene', () => {
    const { result } = renderHook(() => useSceneState('scene-A', 0));
    act(() => { result.current[2]('scene-A', 5); });
    act(() => { result.current[2]('scene-A', (prev: number) => prev * 3); });
    expect(result.current[0]).toBe(15);
  });

  it('setForCurrentScene is no-op when activeSceneId is null', () => {
    const { result } = renderHook(() => useSceneState(null, 0));
    act(() => { result.current[1](99); });
    // Still returns initialValue (null scene has no entry)
    expect(result.current[0]).toBe(0);
  });

  it('multiple useSceneState calls maintain independent state', () => {
    const { result } = renderHook(() => {
      const [a, setA] = useSceneState('scene-A', 'alpha');
      const [b, setB] = useSceneState('scene-A', 'beta');
      return { a, setA, b, setB };
    });

    act(() => { result.current.setA('changed-alpha'); });
    expect(result.current.a).toBe('changed-alpha');
    expect(result.current.b).toBe('beta'); // unaffected
  });

  it('concurrent setForScene calls update independent scenes without cross-contamination', () => {
    let sceneId = 'scene-A';
    const { result, rerender } = renderHook(() => useSceneState<string[]>(sceneId, []));

    // Simulate two scenes composing concurrently — both update via setForScene
    act(() => {
      result.current[2]('scene-A', ['bass', 'drums']);
      result.current[2]('scene-B', ['pad', 'lead', 'arp']);
    });

    // Currently viewing scene A
    expect(result.current[0]).toEqual(['bass', 'drums']);

    // Switch to scene B — should see B's data, not A's
    sceneId = 'scene-B';
    rerender();
    expect(result.current[0]).toEqual(['pad', 'lead', 'arp']);

    // Update scene A while viewing scene B
    act(() => {
      result.current[2]('scene-A', (prev: string[]) => [...prev, 'synth']);
    });

    // Scene B still unchanged
    expect(result.current[0]).toEqual(['pad', 'lead', 'arp']);

    // Switch back to A — update was applied
    sceneId = 'scene-A';
    rerender();
    expect(result.current[0]).toEqual(['bass', 'drums', 'synth']);
  });

  it('works with array state', () => {
    const EMPTY: string[] = [];
    let sceneId = 'scene-A';
    const { result, rerender } = renderHook(() => useSceneState<string[]>(sceneId, EMPTY));

    act(() => { result.current[1](['track-1', 'track-2']); });
    expect(result.current[0]).toEqual(['track-1', 'track-2']);

    // Switch scene — empty
    sceneId = 'scene-B';
    rerender();
    expect(result.current[0]).toEqual([]);

    // Switch back — preserved
    sceneId = 'scene-A';
    rerender();
    expect(result.current[0]).toEqual(['track-1', 'track-2']);
  });
});
