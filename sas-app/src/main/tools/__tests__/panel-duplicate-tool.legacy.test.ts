/**
 * @jest-environment node
 *
 * D-499: panel_duplicate_track on a legacy-engine project runs the OWNING panel's duplicateTrack (the track row's
 * plugin_id), exactly as the Copy button; a track no panel owns is refused in words; a panel refusal is the tool's.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

const mockRow: { value: { plugin_id: string | null; scene_id: string | null } | undefined } = { value: undefined };
jest.mock('../lib/prerequisites', () => ({
  requireProjectAsync: async () => ({ ok: true, project: { id: 'p1' } }),
  findTrackBySelector: async (sel: string) => ({ ok: true, trackId: sel === 'Lead' ? 't-lead' : sel, trackName: sel === 'Lead' ? 'Lead' : sel }),
}));
const mockHost: { calls: Array<[string, string, unknown[]]>; answer: () => unknown; active: string | null } = { calls: [], answer: () => undefined, active: 's1' };
jest.mock('../../ipc-plugin-host', () => ({
  invokePluginHostMethod: async (pluginId: string, method: string, args: unknown[]): Promise<unknown> => {
    if (method === 'getActiveSceneId') return mockHost.active; // a sync read: not recorded
    mockHost.calls.push([pluginId, method, args]);
    const a = mockHost.answer();
    if (a instanceof Error) throw a;
    return a;
  },
}));

import { panel_duplicate_track } from '../panel-duplicate-tool';

beforeEach(() => {
  mockHost.calls = [];
  mockHost.active = 's1';
  mockRow.value = { plugin_id: '@signalsandsorcery/synth-generator', scene_id: 's1' };
});

describe('panel_duplicate_track (legacy-engine project)', () => {
  it("the legacy route (no core project): no panel can own the track (its row was the retired music DB's), nothing copied", async () => {
    const r = await panel_duplicate_track.handler({ track: 'Lead' });
    expect(r.success).toBe(false);
    expect(r.error).toBe('track_not_owned');
    expect(mockHost.calls).toEqual([]);
  });

});
