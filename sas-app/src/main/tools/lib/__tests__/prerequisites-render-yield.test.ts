/**
 * @jest-environment node
 *
 * requireTransitionNotRendering (S-115): an agent's play / deck / transport
 * action is the user's too — background work holding the render lock (the
 * arranger's stem prep) steps aside for it, so the chat never answers
 * "Arrangement stem render in progress". A render the user started (a
 * freeze, an export) still refuses, naming it. The real lock singleton.
 */
import { requireTransitionNotRendering } from '../prerequisites';
import {
  configureTransitionRenderLock,
  resetTransitionRenderLockForTests,
  type TransitionRenderLock,
} from '../../../services/transition-render-lock';

const deckController = { stopCueDeck: async (): Promise<void> => undefined, stopMainDeck: async (): Promise<void> => undefined };
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

let lock: TransitionRenderLock;
beforeEach(() => {
  lock = configureTransitionRenderLock({ deckController });
});
afterEach(() => resetTransitionRenderLockForTests());

it('background prep steps aside: the gate passes once it has', async () => {
  let asked = false;
  let finish: () => void = () => undefined;
  const prep = lock.withLock(() => new Promise<void>((resolve) => { finish = resolve; }), {
    kind: 'arrangement-prep',
    onYieldRequest: () => {
      asked = true;
      setTimeout(finish, 10);
    },
  });
  await tick();
  const gate = await requireTransitionNotRendering('transport_play');
  expect(gate.ok).toBe(true);
  expect(asked).toBe(true);
  await prep;
});

it('a render the user started still refuses, naming it (never "transition" for a freeze)', async () => {
  let finish: () => void = () => undefined;
  const freeze = lock.withLock(() => new Promise<void>((resolve) => { finish = resolve; }), { kind: 'track-freeze' });
  await tick();
  const gate = await requireTransitionNotRendering('transport_play');
  expect(gate.ok).toBe(false);
  if (!gate.ok) {
    expect(gate.errorResult).toMatchObject({ success: false, error: 'TRANSITION_RENDER_IN_PROGRESS', message: 'Track freeze render in progress' });
  }
  finish();
  await freeze;
});
