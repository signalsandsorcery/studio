/**
 * @jest-environment node
 *
 * The panels hear about the musician's own undo and redo, as they do about the undo tool's: what they keep in the
 * scene's data (a fade's position, an animation) has changed.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockHandlers: Record<string, () => Promise<unknown>> = {};
jest.mock('electron', () => ({ ipcMain: { handle: (channel: string, fn: () => Promise<unknown>) => { mockHandlers[channel] = fn; } } }));
jest.mock('../../services/user-intent', () => ({ userIntentHandler: (_channel: string, fn: unknown) => fn }));
let mockResult: { ok: boolean };
jest.mock('../../services/undo-service', () => ({
  undo: async () => mockResult, redo: async () => mockResult, canUndo: async () => true, canRedo: async () => true,
}));

import { registerUndoHandlers } from '../undo';
import { _resetMutationBroadcasterForTests, setMutationBroadcaster } from '../../services/mutation-broadcaster';

describe('undo and redo from the page', () => {
  const sent: Array<[string, unknown]> = [];
  beforeEach(() => {
    sent.length = 0;
    setMutationBroadcaster((event, data) => { sent.push([event, data]); });
    registerUndoHandlers();
  });
  afterEach(() => _resetMutationBroadcasterForTests());

  it.each(['undo', 'redo'])('%s tells the panels, and answers as before', async (action) => {
    mockResult = { ok: true };
    expect(await mockHandlers[`undo:${action}`]!()).toBe(mockResult);
    expect(sent).toEqual([['tool-executed', { action, success: true }]]);
  });

  it('one that changed nothing tells nobody', async () => {
    mockResult = { ok: false };
    await mockHandlers['undo:undo']!();
    await mockHandlers['undo:canUndo']!();
    expect(sent).toEqual([]);
  });
});
