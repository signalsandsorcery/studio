/**
 * @jest-environment node
 *
 * Stable raw reads carry the plugin's Dry/Wet (S-110, engine S-109).
 */
import { readStableRawState } from '../plugin-state-read';

describe('readStableRawState — Dry/Wet (S-110)', () => {
  it('returns the plugin\'s host mix from the last read (null from an engine without it)', async () => {
    const withHost = { getRawPluginState: jest.fn(async () => ({ ok: true as const, data: { state: 'S', host: { dry: 0.2, wet: 0.8 } } })) };
    expect(await readStableRawState(withHost, 't', 0)).toMatchObject({ state: 'S', stable: true, host: { dry: 0.2, wet: 0.8 } });
    const without = { getRawPluginState: jest.fn(async () => ({ ok: true as const, data: { state: 'S' } })) };
    expect((await readStableRawState(without, 't', 0))?.host).toBeNull();
  });
});
