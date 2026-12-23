/** The controls beside a panel's row show what a tool has stored, and keep what the musician changed meanwhile. */
import { act, renderHook } from '@testing-library/react';
import { useSceneRecord } from '../../../sas-plugin-sdk/src/panel-core/scene-record';

type Settings = { rate: string; voices: number };

test('settings that a tool stores are shown at once', async () => {
  const data: Record<string, unknown> = { arp: { rate: '1/16', voices: 2 } };
  const told = new Set<() => void>();
  const host = {
    getSceneData: async (_scene: string, key: string) => (data[key] ?? null) as never,
    setSceneData: async (_scene: string, key: string, value: unknown) => { data[key] = value; },
    onAfterAgentMutation: (listener: () => void) => { told.add(listener); return () => { told.delete(listener); }; },
  };
  const { result, unmount } = renderHook(() => useSceneRecord<Settings>(host, 'verse', 'arp', stored => stored as Settings | null, { rate: '', voices: 0 }, 0));
  await act(async () => undefined);
  expect(result.current[0]).toEqual({ rate: '1/16', voices: 2 });

  data.arp = { rate: '1/8', voices: 2 };
  await act(async () => { for (const tell of told) tell(); });
  expect(result.current[0]).toEqual({ rate: '1/8', voices: 2 });

  await act(async () => { result.current[1]({ voices: 3 }); for (const tell of told) tell(); });
  expect(result.current[0]).toEqual({ rate: '1/8', voices: 3 });
  expect(data.arp).toEqual({ rate: '1/8', voices: 3 });
  unmount();
  expect(told.size).toBe(0);
});
