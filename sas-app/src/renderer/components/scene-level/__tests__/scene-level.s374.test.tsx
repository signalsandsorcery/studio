/**
 * S-374 (D-166) — the scene card's level strip in the renderer:
 *   - the meter store: the engine's true scene meter; one scene's frame wakes only that scene's
 *     card; while the arrangement plays, no meter at all (D-167), back when it stops;
 *   - the strip: the panel fader curve (0 dB at ¾), double-click → 0 dB, disabled on an old engine,
 *     clicks never select the row;
 *   - useSceneLevels: loads the levels, follows `scene:level-changed`, sets optimistically and snaps
 *     back on a refusal; useSceneMeters acquires / releases the engine stream;
 *   - the navigator gives every row a strip only when the host passes a handler.
 */
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import React from 'react';
import { dbToSlider } from '@signalsandsorcery/plugin-sdk';

import { ARRANGEMENT_METER_TTL_MS, createSceneMeterStore } from '../scene-meter-store';
import { SceneLevelStrip, formatSceneLevel, legacyNote, sliderToLevelDb } from '../SceneLevelStrip';
import { withSceneLevelBadges } from '../scene-level-badges';
import type { ArrangementDoc } from '@signalsandsorcery/arranger-contract';
import { useSceneLevels, useSceneMeters } from '../useSceneLevels';
import { VerticalSceneNavigator } from '../../VerticalSceneNavigator';
import type { Scene } from '../../../../music-engine/models/LoopProject';

describe('the meter store', () => {
  it('engine frames: per scene, max of L/R; only that scene\'s listeners wake', () => {
    const store = createSceneMeterStore();
    const verse = jest.fn();
    const chorus = jest.fn();
    store.subscribe('verse', verse);
    store.subscribe('chorus', chorus);
    store.setSceneLevels({ verse: { leftDb: -12, rightDb: -9, clipped: false } });
    expect(store.get('verse')).toEqual({ kind: 'level', peakDb: -9, clipped: false });
    expect(verse).toHaveBeenCalledTimes(1);
    expect(chorus).not.toHaveBeenCalled();
    store.setSceneLevels({ verse: { leftDb: -12, rightDb: -9, clipped: false } }); // same reading: no wake
    expect(verse).toHaveBeenCalledTimes(1);
    expect(store.get('chorus')).toBeNull();
  });

  it('D-167: while the arrangement plays, every card shows NO meter (never an estimate); back after the TTL', () => {
    jest.useFakeTimers();
    try {
      const store = createSceneMeterStore();
      const verse = jest.fn();
      const chorus = jest.fn();
      store.subscribe('verse', verse);
      store.subscribe('chorus', chorus);
      store.setSceneLevels({ verse: { leftDb: -2, rightDb: -2, clipped: false } });
      verse.mockClear();
      store.noteArrangementFrame();
      expect(store.get('verse')).toEqual({ kind: 'unavailable' });
      expect(store.get('chorus')).toEqual({ kind: 'unavailable' });
      expect(verse).toHaveBeenCalledTimes(1);
      expect(chorus).toHaveBeenCalledTimes(1);
      // Further frames (15 Hz) wake nobody; an engine scene frame meanwhile doesn't show through.
      store.noteArrangementFrame();
      store.setSceneLevels({ verse: { leftDb: -3, rightDb: -3, clipped: false } });
      expect(verse).toHaveBeenCalledTimes(1);
      expect(store.get('verse')).toEqual({ kind: 'unavailable' });
      act(() => {
        jest.advanceTimersByTime(ARRANGEMENT_METER_TTL_MS + 1);
      });
      expect(store.get('verse')).toEqual({ kind: 'level', peakDb: -3, clipped: false });
      expect(store.get('chorus')).toBeNull();
      expect(verse).toHaveBeenCalledTimes(2);
      store.dispose();
    } finally {
      jest.useRealTimers();
    }
  });

  it('S-374b: an engine with scene folders meters each scene in the arrangement for real; a scene it does not play shows none', () => {
    jest.useFakeTimers();
    try {
      const store = createSceneMeterStore();
      const chorus = jest.fn();
      store.subscribe('chorus', chorus);
      store.noteArrangementFrame({ scenes: { verse: { leftDb: -8, rightDb: -6, clipped: false }, chorus: { leftDb: -1, rightDb: -2, clipped: true } } });
      expect(store.get('verse')).toEqual({ kind: 'level', peakDb: -6, clipped: false });
      expect(store.get('chorus')).toEqual({ kind: 'level', peakDb: -1, clipped: true });
      expect(store.get('bridge')).toEqual({ kind: 'unavailable' });
      store.noteArrangementFrame({ scenes: { verse: { leftDb: -8, rightDb: -6, clipped: false } } }); // the chorus ends
      expect(store.get('chorus')).toEqual({ kind: 'unavailable' });
      expect(chorus).toHaveBeenCalledTimes(2);
      act(() => {
        jest.advanceTimersByTime(ARRANGEMENT_METER_TTL_MS + 1);
      });
      expect(store.get('verse')).toBeNull();
      store.dispose();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('the strip', () => {
  it('maps the panel fader curve: 0 dB at three quarters, rounded to 0.1 dB, exact 0 near unity', () => {
    expect(sliderToLevelDb(0.75)).toBe(0);
    expect(sliderToLevelDb(dbToSlider(-3))).toBe(-3);
    expect(sliderToLevelDb(1)).toBe(6);
    expect(formatSceneLevel(0)).toBe('0 dB');
    expect(formatSceneLevel(-3.5)).toBe('−3.5 dB');
    expect(formatSceneLevel(1)).toBe('+1.0 dB');
    expect(formatSceneLevel(-60)).toBe('−∞');
  });

  it('shows the level; double-click resets to 0 dB; clicks never reach the row', () => {
    const onChange = jest.fn();
    const rowClick = jest.fn();
    render(
      <div onClick={rowClick}>
        <SceneLevelStrip sceneId="verse" levelDb={-4.5} onChange={onChange} testId="lvl" />
      </div>
    );
    expect(screen.getByTestId('lvl-value').textContent).toBe('−4.5 dB');
    fireEvent.doubleClick(screen.getByTestId('lvl-fader'));
    expect(onChange).toHaveBeenCalledWith(0);
    fireEvent.click(screen.getByTestId('lvl'));
    expect(rowClick).not.toHaveBeenCalled();
  });

  it('a drag sends the level in dB (the fader posts its final value on release)', () => {
    const onChange = jest.fn();
    render(<SceneLevelStrip sceneId="verse" levelDb={0} onChange={onChange} testId="lvl" />);
    const slider = screen.getByTestId('lvl-fader').querySelector('input[type="range"]') as HTMLInputElement;
    fireEvent.mouseDown(slider);
    fireEvent.change(slider, { target: { value: String(dbToSlider(-6)) } });
    fireEvent.mouseUp(slider);
    expect(onChange).toHaveBeenLastCalledWith(-6);
  });

  it('disabled on an engine without scene levels: no reset, the fader disabled', () => {
    const onChange = jest.fn();
    render(<SceneLevelStrip sceneId="verse" levelDb={-2} onChange={onChange} disabled testId="lvl" />);
    fireEvent.doubleClick(screen.getByTestId('lvl-fader'));
    expect(onChange).not.toHaveBeenCalled();
    expect((screen.getByTestId('lvl-fader').querySelector('input') as HTMLInputElement).disabled).toBe(true);
  });

  it('its meter reads its own scene from the store; no meter at all while the arrangement plays', () => {
    jest.useFakeTimers();
    try {
      const store = createSceneMeterStore();
      render(<SceneLevelStrip sceneId="verse" levelDb={0} onChange={jest.fn()} meters={store} testId="lvl" />);
      expect(screen.getByTestId('lvl-meter').getAttribute('data-state')).toBe('level');
      act(() => store.noteArrangementFrame());
      const slot = screen.getByTestId('lvl-meter');
      expect(slot.getAttribute('data-state')).toBe('unavailable');
      expect(slot.childElementCount).toBe(0);
      act(() => {
        jest.advanceTimersByTime(ARRANGEMENT_METER_TTL_MS + 1);
      });
      expect(screen.getByTestId('lvl-meter').getAttribute('data-state')).toBe('level');
      store.dispose();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('D-167: a legacy Match gain in the level', () => {
  it('the strip marks it (tooltip says arrangement only, and that the fader makes it one level); none at 0', () => {
    const { rerender } = render(<SceneLevelStrip sceneId="verse" levelDb={-14} legacyDb={-12} onChange={jest.fn()} testId="lvl" />);
    const marker = screen.getByTestId('lvl-legacy');
    expect(marker.getAttribute('title')).toBe(legacyNote(-12));
    expect(legacyNote(-12)).toMatch(/−12\.0 dB.*arrangement only/);
    expect(screen.getByTestId('lvl-value').textContent).toBe('−14.0 dB');
    rerender(<SceneLevelStrip sceneId="verse" levelDb={-14} onChange={jest.fn()} testId="lvl" />);
    expect(screen.queryByTestId('lvl-legacy')).toBeNull();
  });

  it('the arrangement\'s section badges show each scene\'s ONE level (display only; the doc object is not mutated)', () => {
    const doc = { schema: 'sas-arrangement/1', id: 'a', projectId: 'p', name: 'A', instances: {}, variants: {}, sceneGains: { old: { gainDb: -1, source: 'manual' } } } as unknown as ArrangementDoc;
    const shown = withSceneLevelBadges(doc, { verse: { gainDb: -3, source: 'kick-match' } });
    expect(shown?.sceneGains).toEqual({ verse: { gainDb: -3, source: 'kick-match' } });
    expect(doc.sceneGains).toEqual({ old: { gainDb: -1, source: 'manual' } });
    expect(withSceneLevelBadges(doc, {})?.sceneGains).toBeUndefined();
    const plain = { ...doc, sceneGains: undefined } as unknown as ArrangementDoc;
    delete (plain as { sceneGains?: unknown }).sceneGains;
    expect(withSceneLevelBadges(plain, {})).toBe(plain);
    expect(withSceneLevelBadges(null, { verse: { gainDb: 1, source: 'manual' } })).toBeNull();
  });
});

describe('the hooks', () => {
  type Api = {
    getLevels: jest.Mock;
    setLevel: jest.Mock;
    acquireLevelStream: jest.Mock;
    releaseLevelStream: jest.Mock;
    onLevels: jest.Mock;
  };
  let api: Api;
  let domain: Array<(e: { type: string; payload: Record<string, unknown> }) => void>;
  let levelsPush: Array<(push: { levels: Record<string, { leftDb: number; rightDb: number; clipped: boolean }> }) => void>;

  beforeEach(() => {
    domain = [];
    levelsPush = [];
    api = {
      getLevels: jest.fn(async () => ({ success: true, supported: 'yes', levels: { verse: -2 }, legacy: {}, gains: { verse: { gainDb: -2, source: 'manual' } } })),
      setLevel: jest.fn(async (_sceneId: string, levelDb: number) => ({ success: true, levelDb })),
      acquireLevelStream: jest.fn(async () => ({ success: true })),
      releaseLevelStream: jest.fn(async () => ({ success: true })),
      onLevels: jest.fn((cb) => {
        levelsPush.push(cb);
        return (): void => undefined;
      }),
    };
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      scene: api,
      events: {
        onDomainEvent: (_type: string, cb: (e: { type: string; payload: Record<string, unknown> }) => void) => {
          domain.push(cb);
          return (): void => undefined;
        },
      },
      arrangement: { on: (): (() => void) => (): void => undefined },
    };
  });
  afterEach(() => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  const flush = async (): Promise<void> => {
    await act(async () => {
      for (let i = 0; i < 4; i++) await Promise.resolve();
    });
  };

  it('loads the levels + support; follows scene:level-changed (then re-reads); sets optimistically', async () => {
    const { result } = renderHook(() => useSceneLevels('p1'));
    await flush();
    expect(result.current.levels).toEqual({ verse: -2 });
    expect(result.current.gains).toEqual({ verse: { gainDb: -2, source: 'manual' } });
    expect(result.current.support).toBe('yes');
    api.getLevels.mockResolvedValue({ success: true, supported: 'yes', levels: { verse: -2, chorus: -6 }, legacy: {}, gains: {} });
    act(() => domain.forEach((cb) => cb({ type: 'scene:level-changed', payload: { sceneId: 'chorus', levelDb: -6 } })));
    expect(result.current.levels).toEqual({ verse: -2, chorus: -6 });
    await flush();
    expect(api.getLevels).toHaveBeenCalledTimes(2);
    api.getLevels.mockResolvedValue({ success: true, supported: 'yes', levels: { chorus: -6 }, legacy: {}, gains: {} });
    act(() => result.current.setLevel('verse', 0));
    expect(result.current.levels).toEqual({ chorus: -6 });
    expect(api.setLevel).toHaveBeenCalledWith('verse', 0);
  });

  it('D-167: a legacy gain is tracked per scene; an event without one, or a set, clears its mark', async () => {
    api.getLevels.mockResolvedValue({ success: true, supported: 'yes', levels: { verse: -14 }, legacy: { verse: -12 }, gains: {} });
    const { result } = renderHook(() => useSceneLevels('p1'));
    await flush();
    expect(result.current.legacy).toEqual({ verse: -12 });
    act(() => domain.forEach((cb) => cb({ type: 'scene:level-changed', payload: { sceneId: 'chorus', levelDb: 1, legacyGainDb: 3 } })));
    expect(result.current.legacy).toEqual({ verse: -12, chorus: 3 });
    act(() => result.current.setLevel('verse', -5));
    expect(result.current.legacy).toEqual({ chorus: 3 });
  });

  it('a refused set snaps back to the stored truth', async () => {
    const { result } = renderHook(() => useSceneLevels('p1'));
    await flush();
    api.setLevel.mockResolvedValueOnce({ success: false, error: 'unsupported' });
    api.getLevels.mockResolvedValueOnce({ success: true, supported: 'no', levels: { verse: -2 } });
    act(() => result.current.setLevel('verse', -9));
    expect(result.current.levels.verse).toBe(-9);
    await flush();
    expect(result.current.levels).toEqual({ verse: -2 });
    expect(result.current.support).toBe('no');
  });

  it('useSceneMeters: acquires the stream while mounted and feeds the store; releases on unmount; nothing when disabled', async () => {
    const { result, unmount } = renderHook(() => useSceneMeters(true));
    expect(api.acquireLevelStream).toHaveBeenCalledTimes(1);
    act(() => levelsPush.forEach((cb) => cb({ levels: { verse: { leftDb: -5, rightDb: -7, clipped: false } } })));
    expect(result.current.get('verse')).toEqual({ kind: 'level', peakDb: -5, clipped: false });
    unmount();
    expect(api.releaseLevelStream).toHaveBeenCalledTimes(1);
    renderHook(() => useSceneMeters(false));
    expect(api.acquireLevelStream).toHaveBeenCalledTimes(1);
  });
});

describe('the navigator', () => {
  const scene = (id: string, name: string): Scene =>
    ({
      id,
      name,
      displayName: name,
      bars: 4,
      chordProgression: { key: { tonic: 'A', mode: 'minor' } },
      timeSignature: '4/4',
    }) as unknown as Scene;

  beforeAll(() => {
    if (typeof window.PointerEvent === 'undefined') {
      (window as unknown as { PointerEvent: unknown }).PointerEvent = class extends MouseEvent {};
    }
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
    Element.prototype.scrollIntoView = jest.fn();
  });

  it('a strip per row only when the host passes the handler; it names its own scene', () => {
    const scenes = [scene('verse', 'Verse'), scene('chorus', 'Chorus')];
    const { rerender } = render(<VerticalSceneNavigator scenes={scenes} activeSceneId={null} onSceneSwitch={jest.fn()} onSceneCreate={jest.fn()} />);
    expect(screen.queryAllByTestId('vertical-scene-nav-level')).toHaveLength(0);
    const onLevel = jest.fn();
    const onSwitch = jest.fn();
    rerender(
      <VerticalSceneNavigator
        scenes={scenes}
        activeSceneId={null}
        onSceneSwitch={onSwitch}
        onSceneCreate={jest.fn()}
        sceneLevels={{ chorus: -3 }}
        onSceneLevelChange={onLevel}
      />
    );
    const strips = screen.getAllByTestId('vertical-scene-nav-level');
    expect(strips.map((s) => s.getAttribute('data-scene-id'))).toEqual(['verse', 'chorus']);
    expect(screen.getAllByTestId('vertical-scene-nav-level-value').map((v) => v.textContent)).toEqual(['0 dB', '−3.0 dB']);
    fireEvent.doubleClick(screen.getAllByTestId('vertical-scene-nav-level-fader')[1]);
    expect(onLevel).toHaveBeenCalledWith('chorus', 0);
    expect(onSwitch).not.toHaveBeenCalled();
  });
});
