/**
 * @jest-environment node
 *
 * Trial 1 round 2 (Steve: "looks like I cannot set the bars?"): `scene:setBars` / `scene:setTimeSignature` on a core
 * project ran the music-DB bodies ("No active project"). They now run the registry's core tools; the replies keep the
 * legacy shape the renderer reads.
 */
import { describe, expect, it, jest } from '@jest/globals';
import { coreSetSceneBars, coreSetSceneTimeSignature } from '../core-scene-ipc';
import type { OperationResult } from '../../../shared/types/tool-registry.types';

type Exec = (name: string, params: Record<string, unknown>) => Promise<OperationResult>;
const SCENE = 'bd7a5e22-cdb1-4e6b-b3da-f6daae999ff0';

function exec(result: OperationResult): jest.Mock<Exec> {
  return jest.fn<Exec>(async () => result);
}

describe('coreSetSceneBars', () => {
  it('runs scene_set_bars with the scene and barLength', async () => {
    const e = exec({ success: true, action: 'scene_set_bars', message: 'ok', changes: { sceneId: SCENE, barLength: 8, previous: 4 } });
    expect(await coreSetSceneBars(SCENE, 8, e)).toEqual({ success: true, bars: 8, chordProgressionCleared: false }); // no document held: no chords known to clear
    expect(e).toHaveBeenCalledWith('scene_set_bars', { sceneId: SCENE, barLength: 8 });
  });

  it('the same length: nothing cleared', async () => {
    const e = exec({ success: true, action: 'scene_set_bars', message: 'ok', changes: { sceneId: SCENE, barLength: 4, previous: 4 } });
    expect(await coreSetSceneBars(SCENE, 4, e)).toEqual({ success: true, bars: 4, chordProgressionCleared: false });
  });

  it('a length outside 2/4/8/16 is refused before anything is sent', async () => {
    const e = exec({ success: true, action: 'scene_set_bars', message: 'ok' });
    expect((await coreSetSceneBars(SCENE, 5, e)).success).toBe(false);
    expect(e).not.toHaveBeenCalled();
  });

  it('a refusal carries the tool message', async () => {
    const e = exec({ success: false, action: 'scene_set_bars', message: 'Scene not found: x', error: 'scene_not_found' });
    expect(await coreSetSceneBars(SCENE, 8, e)).toEqual({ success: false, error: 'Scene not found: x' });
  });
});

describe('coreSetSceneTimeSignature', () => {
  it('runs scene_set_time_signature and answers the meter set', async () => {
    const e = exec({ success: true, action: 'scene_set_time_signature', message: 'ok', changes: { sceneId: SCENE, timeSignature: '3/4' } });
    expect(await coreSetSceneTimeSignature(SCENE, '3/4', e)).toMatchObject({ success: true, timeSignature: '3/4' });
    expect(e).toHaveBeenCalledWith('scene_set_time_signature', { sceneId: SCENE, timeSignature: '3/4' });
  });

  it('a locked scene (tracks) is the tool refusal', async () => {
    const e = exec({ success: false, action: 'scene_set_time_signature', message: "Scene 'x' has tracks: its time signature is locked" });
    expect(await coreSetSceneTimeSignature(SCENE, '3/4', e)).toEqual({ success: false, error: "Scene 'x' has tracks: its time signature is locked" });
  });
});
