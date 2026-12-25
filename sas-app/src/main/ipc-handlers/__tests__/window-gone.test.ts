/** @jest-environment node */
import { describe, expect, it } from '@jest/globals';
import { EventEmitter } from 'events';
import type { WebContents } from 'electron';
import { windowGone } from '../window-gone';

const ask = () => {
  const sender = new EventEmitter();
  return { sender, gone: windowGone(sender as unknown as WebContents) };
};

describe('a window that asked and is gone', () => {
  it.each([['destroyed', undefined], ['render-process-gone', undefined], ['did-start-navigation', { isMainFrame: true, isSameDocument: false }]])('%s ends what it asked for', (event, details) => {
    const { sender, gone } = ask();
    sender.emit(event, details);
    expect(gone.signal.aborted).toBe(true);
  });

  it('a frame inside it or a place in the same page does not, and nothing listens on afterwards', () => {
    const { sender, gone } = ask();
    sender.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    expect(gone.signal.aborted).toBe(false);
    gone.forget();
    expect(sender.eventNames()).toEqual([]);
  });
});
