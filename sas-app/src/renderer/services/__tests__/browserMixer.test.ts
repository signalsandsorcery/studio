import { toPanelBus, withBus } from '../browserMixer';
import { loadProjectState, saveProjectState, setPanelBus, setSceneLevel } from '../browserProjectPersistence';

const track = (ownMuted = false, ownSolo = false) => ({ pluginId: 'synth', ownMuted, ownSolo });

/** The engine's rule on the flags `withBus` gives it: heard when unmuted and, under any solo, soloed. */
function heard(tracks: ReturnType<typeof track>[], buses: Parameters<typeof withBus>[1][]): boolean[] {
  const mixed = tracks.map((t, i) => withBus(t, buses[i]));
  const anySolo = mixed.some((t) => t.solo);
  return mixed.map((t) => !t.muted && (!anySolo || t.solo));
}

describe('a panel bus in the mix', () => {
  const muted = toPanelBus({ muted: true });
  const soloed = toPanelBus({ soloed: true });

  it('a muted bus silences its tracks, a soloed track in it too', () => {
    expect(heard([track(), track()], [muted, undefined])).toEqual([false, true]);
    expect(heard([track(false, true), track()], [muted, undefined])).toEqual([false, false]);
  });

  it('a soloed bus solos its tracks; a muted track in it stays silent', () => {
    expect(heard([track(), track(true), track()], [soloed, soloed, undefined])).toEqual([true, false, false]);
  });

  it('a soloed track and a soloed bus are heard together', () => {
    expect(heard([track(false, true), track(), track()], [undefined, soloed, undefined])).toEqual([true, true, false]);
  });

  it('reads stored values safely', () => {
    expect(toPanelBus(null)).toEqual({ volumeDb: 0, muted: false, soloed: false });
    expect(toPanelBus({ volumeDb: 40, muted: 'yes' })).toEqual({ volumeDb: 6, muted: false, soloed: false });
    expect(toPanelBus({ volumeDb: -900 }).volumeDb).toBe(-60);
    expect(toPanelBus({ volumeDb: Number.NaN }).volumeDb).toBe(0);
  });
});

describe('a panel bus in the scene', () => {
  beforeEach(() => {
    localStorage.clear();
    const scene = { id: 's1', updatedAt: '' };
    saveProjectState({ projectId: 'p1', activeSceneId: 's1', scenes: { s1: scene, s2: { ...scene, id: 's2' } }, updatedAt: '' });
  });

  it('is saved, one value at a time, for its own panel and scene only', () => {
    expect(setPanelBus('p1', 's1', '@sas/synth', { volumeDb: -6 }).success).toBe(true);
    expect(setPanelBus('p1', 's1', '@sas/synth', { muted: true }).success).toBe(true);
    const { scenes } = loadProjectState('p1');
    expect(scenes.s1.panelBuses).toEqual({ '@sas/synth': { volumeDb: -6, muted: true, soloed: false } });
    expect(scenes.s2.panelBuses).toBeUndefined();
  });

  it('keeps the scene fader beside it, within its range', () => {
    setSceneLevel('p1', 's1', -6);
    setPanelBus('p1', 's1', '@sas/synth', { soloed: true });
    setSceneLevel('p1', 's2', 99);
    const { scenes } = loadProjectState('p1');
    expect([scenes.s1.levelDb, scenes.s2.levelDb]).toEqual([-6, 6]);
  });

  it('refuses a scene the project does not have and an unsafe panel id', () => {
    expect(setPanelBus('p1', 'nope', '@sas/synth', { muted: true }).success).toBe(false);
    expect(setPanelBus('p1', 's1', '__proto__', { muted: true }).success).toBe(false);
  });
});
