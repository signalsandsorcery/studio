/** Loop markers belong to one project, though every new project's first scene has the same id. Through the real shim. */
import { describe, expect, it } from '@jest/globals';
import { loadBrowserShim } from './loadBrowserShim';

interface Range { startBar: number; endBar: number }
interface Opened { success: boolean; projectId?: string }
interface ShimApi {
  binding: { newProject(options: { name: string }): Promise<Opened>; openProject(id: string): Promise<Opened> };
  scene: {
    setLoopRange(sceneId: string, range: Range | null): Promise<{ success: boolean }>;
    getLoopRanges(sceneIds: string[]): Promise<{ ranges: Record<string, Range | null> }>;
  };
}

describe('Web: loop markers', () => {
  it('of one project are not on the first scene of another, and are back when it opens again', async () => {
    const api = loadBrowserShim<ShimApi>();
    const range = async () => (await api.scene.getLoopRanges(['scene-1'])).ranges['scene-1'];
    const one = await api.binding.newProject({ name: 'One' });
    expect(await api.scene.setLoopRange('scene-1', { startBar: 1, endBar: 2 })).toMatchObject({ success: true });
    expect(await range()).toEqual({ startBar: 1, endBar: 2 });
    expect(await api.binding.newProject({ name: 'Two' })).toMatchObject({ success: true });
    expect(await range()).toBeNull();
    // Clearing here leaves the other project's markers alone.
    expect(await api.scene.setLoopRange('scene-1', null)).toMatchObject({ success: true });
    expect(await api.binding.openProject(one.projectId!)).toMatchObject({ success: true });
    expect(await range()).toEqual({ startBar: 1, endBar: 2 });
  });
});
