/**
 * What every generator panel owes a musician in the scene that leads from one scene to the next, and for notes drawn by
 * hand: called by a test of each panel, on the whole panel.
 */
import type { ComponentType } from 'react';
import { GeneratorStudio } from './generator-studio';

type Curve = Array<{ time: number; db: number }>;
const notes = [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 }];

class Studio extends GeneratorStudio {
  curves: Record<string, Curve> = {};

  constructor(more: Record<string, unknown>) {
    super(() => ({}), more);
    const sound = (dbId: string): unknown => ({ kind: 'preset', label: dbId, state: dbId, stateType: 'valuetree' });
    this.give({
      listSceneFamilyTracks: async (scene: string) => [{ dbId: `${scene}-part`, name: `${scene} part` }],
      getSceneName: async (scene: string) => scene,
      getSceneKey: async () => null,
      readImportableTrackMidi: async () => ({ clips: [{ notes }] }),
      getTrackSound: async (dbId: string) => (dbId.endsWith('-part') ? sound(dbId) : null),
      generateWithLLM: async () => ({ content: JSON.stringify({ role: 'lead', notes }) }),
      postProcessMidi: async (made: unknown) => made,
      getValidRoles: () => ['lead'],
      setTrackVolumeAutomation: async (id: string, curve: Curve) => { this.curves[id] = curve; },
      setTrackVolume: async () => undefined,
      auditionNote: async () => undefined,
      clearMidi: async (id: string) => { this.tracks.find((t) => t.id === id)!.notes = []; },
      ...more,
    });
  }

  one(end: string): HTMLElement {
    const found = this.all(`[data-testid$="${end}"]`);
    if (found.length !== 1) throw new Error(`${found.length} elements end in "${end}"`);
    return found[0];
  }

  level(n: number): [number, number] {
    const curve = this.curves[this.tracks[n].id];
    return [curve[0].db, curve[curve.length - 1].db];
  }
}

export function betweenScenes(Plugin: new () => { getUIComponent(): unknown }, more: Record<string, unknown> = {}): void {
  const Panel = new Plugin().getUIComponent() as ComponentType<never>;
  let studio: Studio;
  beforeEach(() => {
    for (const level of ['warn', 'error', 'log'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
    studio = new Studio(more);
  });
  afterEach(async () => {
    await studio.close();
    jest.restoreAllMocks();
  });

  describe('a crossfade', () => {
    beforeEach(async () => {
      studio.context = { sceneType: 'transition', transitionFromSceneId: 'verse', transitionToSceneId: 'chorus' };
      await studio.open(Panel);
      await studio.press(studio.one('view-toggle'));
    });
    const mute = (what: string): HTMLElement => studio.all(`[data-testid="crossfade-track-row"] [data-testid="sdk-${what}-button"]`)[0];

    it('takes the first part to silence and brings the second one in', async () => {
      await studio.press(studio.one('transition-designer-create-0'));
      expect(studio.tracks).toHaveLength(2);
      const [out, into] = [studio.level(0), studio.level(1)];
      expect(out[0]).toBeCloseTo(0, 1);
      expect(out[1]).toBeLessThan(-40);
      expect(into[0]).toBeLessThan(-40);
      expect(into[1]).toBeCloseTo(0, 1);
    });

    it('whose levels the engine refuses is not reported as made, and leaves nothing behind', async () => {
      studio.refuse.add('setTrackVolumeAutomation');
      await studio.press(studio.one('transition-designer-create-0'));
      expect(studio.tracks).toEqual([]);
      expect(studio.one('transition-designer-row-error-0').textContent).toContain('refused');
      expect(studio.toasts.join()).not.toContain('created');
    });

    it('is muted and soloed as one, and its buttons go back when the engine refuses', async () => {
      await studio.press(studio.one('transition-designer-create-0'));
      await studio.press(studio.one('view-toggle'));
      await studio.press(mute('mute'));
      expect(studio.tracks.map((t) => t.muted)).toEqual([true, true]);
      studio.refuse.add('setTrackMute').add('setTrackSolo');
      await studio.press(mute('mute'));
      await studio.press(mute('solo'));
      expect([mute('mute').title, mute('solo').title]).toEqual(['Unmute track', 'Solo track']);
      studio.refuse.clear();
      await studio.press(mute('solo'));
      expect(studio.tracks.map((t) => t.solo)).toEqual([true, true]);
    });
  });

  it('a note drawn just before the panel closes is kept', async () => {
    const { id } = studio.put('part');
    const kept = (): number => studio.tracks.find((t) => t.id === id)!.notes.length;
    await studio.open(Panel);
    await studio.press('sdk-plugin-button');
    await studio.press('sdk-drawer-tab-edit');
    const grid = studio.at('sdk-pr-grid');
    for (const type of ['pointerdown', 'pointerup']) await studio.fire(grid, new MouseEvent(type, { bubbles: true, clientX: 0, clientY: 0 }));
    expect([studio.at('sdk-pr-note-count').textContent, kept()]).toEqual([expect.stringMatching(/^1 /), 0]);
    await studio.close();
    await studio.settle();
    expect(kept()).toBe(1);
  });
}
