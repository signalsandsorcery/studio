/**
 * @jest-environment node
 *
 * The engine names the moment at which a wrap is heard, and cuts a take exactly there only when it gets the same number
 * back. It may lie a little ahead, and is larger than 2^53 on a machine that has been awake for months.
 */
type Listener = (event: { eventName: string; params: Record<string, unknown> }) => void;
const mockListeners = new Set<Listener>();
let mockEngine: unknown;
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => mockEngine,
  onSharedEngineEvent: (listener: Listener) => { mockListeners.add(listener); return () => mockListeners.delete(listener); },
}));
jest.mock('electron', () => ({ app: { getPath: () => '/tmp' }, ipcMain: { handle: jest.fn() } }));

import { AudioMethods } from '../../../audio-engine/engine-mixins/audio';
import type { DeckBoundaryEvent } from '../../../shared/types/plugin-sdk.types';
import { CORE_STORE_RECORDING_HOST_HANDLERS } from '../core-recording-host';
import { SceneContextMethods } from '../plugin-host-mixins/scene-context';

it.each([
  ['ahead of now', String(process.hrtime.bigint() + 40_000_000n)],
  ['beyond 2^53', '12345678901234568'],
])('a wrap\'s time comes back to the engine digit for digit: %s', async (_when, digits) => {
  const sent: string[] = [];
  class Wire { callMethod(method: string, params: object) { sent.push(JSON.stringify({ method, params })); return Promise.resolve({ ok: true, data: { success: true } }); } }
  mockEngine = new (AudioMethods(Wire as never) as unknown as new () => object)();
  class Base { protected readonly eventUnsubscribers: (() => void)[] = []; }
  const host = new (SceneContextMethods(Base as never) as unknown as new () => { onDeckBoundary(l: (e: DeckBoundaryEvent) => void): void })();
  const told: DeckBoundaryEvent[] = [];
  host.onDeckBoundary((event) => told.push(event));
  // As it arrives on the wire.
  const params = JSON.parse(`{"deckId":"loop-a","loopCount":0,"boundaryHostTimeNs":${digits}}`) as Record<string, unknown>;
  for (const listener of mockListeners) listener({ eventName: 'deckBoundary', params });
  mockListeners.clear();
  await CORE_STORE_RECORDING_HOST_HANDLERS.markRecordingChunkBoundary!({ assertAudioCapture: () => undefined } as never, [told[0]!.boundaryHostTimeNs]);
  expect(sent).toEqual([`{"method":"audio.markRecordingChunkBoundary","params":{"boundaryHostTimeNs":${digits}}}`]);
});
