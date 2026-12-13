/**
 * SequencePlaybackController — Phase 3 #2 scaffold tests.
 *
 * Pins the state-machine semantics defined by the playback rules:
 *   R13.1  startSequence loads stack, queues item 1.
 *   R13.3  stopSequence clears queue (R10.4 mirror).
 *   R13.4  individual click during running sequence queues at next bar;
 *          after the swap the cursor jumps to the clicked item's index
 *          (sequence-resume-from-clicked-position).
 *   Wrap   sequence loops to item 0 after the last item.
 *
 * The renderer migration to consume this service is tracked separately;
 * these tests lock the contract so that consumers can be written against
 * the interface today and the implementation can evolve underneath.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  SequencePlaybackController,
  type SequenceItem,
  type SequenceState,
  resetSequencePlaybackControllerForTests,
  getSequencePlaybackController,
} from '../sequence-playback-controller';

const STACK: SequenceItem[] = [
  { index: 0, type: 'scene', id: 'scene-a', repeat: 1 },
  { index: 1, type: 'scene', id: 'scene-b', repeat: 1 },
  { index: 2, type: 'scene', id: 'scene-c', repeat: 1 },
];

describe('SequencePlaybackController', () => {
  let controller: SequencePlaybackController;

  beforeEach(() => {
    resetSequencePlaybackControllerForTests();
    controller = new SequencePlaybackController();
  });

  describe('initial + stopped state', () => {
    it('starts not running with no current/queued', () => {
      const s = controller.getState();
      expect(s.running).toBe(false);
      expect(s.currentIndex).toBeNull();
      expect(s.queuedIndex).toBeNull();
    });

    it('subscribers immediately receive the current state', () => {
      const listener = jest.fn();
      controller.subscribe(listener);
      expect(listener).toHaveBeenCalledWith(expect.objectContaining({ running: false }));
    });
  });

  describe('startSequence (R13.1)', () => {
    it('plays item 0 and queues item 1', () => {
      controller.startSequence(STACK);
      const s = controller.getState();
      expect(s.running).toBe(true);
      expect(s.currentIndex).toBe(0);
      expect(s.queuedIndex).toBe(1);
      expect(s.queuedFromClick).toBe(false);
    });

    it('with single-item stack queues nothing', () => {
      controller.startSequence([STACK[0]]);
      expect(controller.getState().queuedIndex).toBeNull();
    });

    it('with empty stack does nothing', () => {
      controller.startSequence([]);
      expect(controller.getState().running).toBe(false);
    });
  });

  describe('onTransitionSwap (R13.2 auto-advance)', () => {
    it('promotes queued to current and re-queues the next natural item', () => {
      controller.startSequence(STACK);
      controller.onTransitionSwap();
      const s = controller.getState();
      expect(s.currentIndex).toBe(1);
      expect(s.queuedIndex).toBe(2);
      expect(s.queuedFromClick).toBe(false);
    });

    it('wraps from last item back to 0', () => {
      controller.startSequence(STACK);
      controller.onTransitionSwap();   // 0 → 1
      controller.onTransitionSwap();   // 1 → 2
      controller.onTransitionSwap();   // 2 → 0 (wrap)
      const s = controller.getState();
      expect(s.currentIndex).toBe(0);
      expect(s.queuedIndex).toBe(1);
    });

    it('is a no-op when not running', () => {
      controller.onTransitionSwap();
      expect(controller.getState().running).toBe(false);
    });
  });

  describe('queueAt (R13.4 individual click)', () => {
    it('overlays the queue with the clicked item; cursor stays put', () => {
      controller.startSequence(STACK);
      // Sequence is running on 0 with 1 queued. User clicks scene-c.
      controller.queueAt(STACK[2], 'next-bar');
      const s = controller.getState();
      expect(s.currentIndex).toBe(0);
      expect(s.queuedIndex).toBe(2);
      expect(s.queuedFromClick).toBe(true);
    });

    it('after swap, cursor jumps to the clicked item — natural-next is from THAT index', () => {
      controller.startSequence(STACK);
      controller.queueAt(STACK[2], 'next-bar');  // queue scene-c
      controller.onTransitionSwap();              // swap fires
      const s = controller.getState();
      expect(s.currentIndex).toBe(2);
      // Natural-next from index 2 wraps to index 0.
      expect(s.queuedIndex).toBe(0);
      expect(s.queuedFromClick).toBe(false);
    });

    it('rapid double-click overwrites queue (last-write-wins, R9.7)', () => {
      controller.startSequence(STACK);
      controller.queueAt(STACK[2], 'next-bar');  // first click
      controller.queueAt(STACK[1], 'next-bar');  // second click before bar boundary
      const s = controller.getState();
      expect(s.queuedIndex).toBe(1);
      expect(s.queuedFromClick).toBe(true);
    });

    it('is a no-op when not running (defensive: clicks while sequence stopped use playScene path)', () => {
      controller.queueAt(STACK[1], 'next-bar');
      expect(controller.getState().queuedIndex).toBeNull();
    });
  });

  describe('stopSequence (R10.4 / R13.3)', () => {
    it('clears the queue and the cursor', () => {
      controller.startSequence(STACK);
      controller.queueAt(STACK[2], 'next-bar');
      controller.stopSequence();
      const s = controller.getState();
      expect(s.running).toBe(false);
      expect(s.currentIndex).toBeNull();
      expect(s.queuedIndex).toBeNull();
    });

    it('subsequent startSequence begins fresh from item 0', () => {
      controller.startSequence(STACK);
      controller.onTransitionSwap();   // 0 → 1
      controller.stopSequence();
      controller.startSequence(STACK);
      expect(controller.getState().currentIndex).toBe(0);
    });
  });

  describe('subscriber notifications', () => {
    it('fires on every state transition', () => {
      const listener = jest.fn();
      controller.subscribe(listener);
      const before = listener.mock.calls.length;

      controller.startSequence(STACK);
      controller.onTransitionSwap();
      controller.queueAt(STACK[2], 'next-bar');
      controller.stopSequence();

      // 4 transitions after the initial subscribe-replay.
      expect(listener.mock.calls.length - before).toBe(4);
    });

    it('unsubscribe stops further notifications', () => {
      const listener = jest.fn();
      const unsub = controller.subscribe(listener);
      const beforeUnsub = listener.mock.calls.length;
      unsub();
      controller.startSequence(STACK);
      expect(listener.mock.calls.length).toBe(beforeUnsub);
    });

    it('a throwing listener does not break others', () => {
      const ok = jest.fn();
      controller.subscribe(() => { throw new Error('boom'); });
      controller.subscribe(ok);
      controller.startSequence(STACK);
      // The throwing listener didn't prevent ok from receiving the update.
      const okStates = ok.mock.calls.map((c: unknown[]) => (c[0] as SequenceState).currentIndex);
      expect(okStates).toContain(0);
    });
  });

  describe('singleton accessor', () => {
    it('returns the same instance across calls', () => {
      const a = getSequencePlaybackController();
      const b = getSequencePlaybackController();
      expect(a).toBe(b);
    });

    it('resetForTests drops the singleton', () => {
      const a = getSequencePlaybackController();
      resetSequencePlaybackControllerForTests();
      const b = getSequencePlaybackController();
      expect(a).not.toBe(b);
    });
  });
});
