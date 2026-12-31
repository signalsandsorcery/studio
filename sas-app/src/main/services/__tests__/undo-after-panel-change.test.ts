/** The Undo button takes back a panel's change that is still on its way to the engine, and not the step before it. */
import { expect, it, jest } from '@jest/globals';

const order: string[] = [];
jest.mock('../core-project-state', () => ({
  ...(jest.requireActual('../core-project-state') as object), isCoreProjectOpen: () => true,
}));
jest.mock('../core-write-context', () => ({
  ...(jest.requireActual('../core-write-context') as object),
  stepCore: async (undo: boolean) => { order.push(undo ? 'undo' : 'redo'); return { ok: true, data: { seq: 2, steps: [1], caughtUp: false } }; },
}));

import { addCoreAppDataCloseHook } from '../core-app-data';
import { redo, undo } from '../undo-service';

it.each(['undo', 'redo'])('%s comes after the change', async (name) => {
  order.length = 0;
  const remove = addCoreAppDataCloseHook({
    flush: async () => undefined, reset: () => undefined,
    sendWaiting: async () => { await new Promise((resolve) => setTimeout(resolve, 20)); order.push('change'); },
  });
  try {
    expect((await (name === 'undo' ? undo() : redo())).ok).toBe(true);
  } finally { remove(); }
  expect(order).toEqual(['change', name]);
});
