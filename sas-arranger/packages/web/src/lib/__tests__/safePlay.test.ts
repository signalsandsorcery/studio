/**
 * play()/pause() race: the pending play promise rejects with AbortError when
 * pause() lands before playback starts. That is normal operation and must
 * never surface as an unhandled rejection; real refusals still get reported.
 */
import { describe, expect, it, vi } from 'vitest';

import { isPlayInterruption, safePlay } from '../safePlay';

/** Minimal media element: play() settles only when playback "starts" or pause() interrupts it. */
function fakeMedia(): { play(): Promise<void>; pause(): void; start(): void } {
  let settle: { resolve: () => void; reject: (e: unknown) => void } | null = null;
  return {
    play: () =>
      new Promise<void>((resolve, reject) => {
        settle = { resolve, reject };
      }),
    pause: () => {
      settle?.reject(new DOMException('The play() request was interrupted by a call to pause().', 'AbortError'));
      settle = null;
    },
    start: () => {
      settle?.resolve();
      settle = null;
    },
  };
}

describe('safePlay', () => {
  it('reports "started" once playback begins', async () => {
    const media = fakeMedia();
    const outcome = safePlay(media);
    media.start();
    await expect(outcome).resolves.toBe('started');
  });

  it('swallows the pause()-during-buffering interruption silently (the tap-tap race)', async () => {
    const media = fakeMedia();
    const warn = vi.fn();
    const outcome = safePlay(media, warn);
    media.pause(); // second tap before the first play() settled
    await expect(outcome).resolves.toBe('interrupted');
    expect(warn).not.toHaveBeenCalled();
  });

  it('reports — but never throws — a genuine refusal such as the autoplay policy', async () => {
    const warn = vi.fn();
    const media = {
      play: () => Promise.reject(new DOMException('play() failed because the user did not interact', 'NotAllowedError')),
    };
    await expect(safePlay(media, warn)).resolves.toBe('refused');
    expect(warn).toHaveBeenCalledTimes(1);
    expect((warn.mock.calls[0][1] as DOMException).name).toBe('NotAllowedError');
  });
});

describe('isPlayInterruption', () => {
  it('matches AbortError by name, whatever the constructor', () => {
    expect(isPlayInterruption(new DOMException('x', 'AbortError'))).toBe(true);
    expect(isPlayInterruption({ name: 'AbortError' })).toBe(true);
  });

  it('rejects everything else', () => {
    expect(isPlayInterruption(new DOMException('x', 'NotAllowedError'))).toBe(false);
    expect(isPlayInterruption(new Error('AbortError'))).toBe(false);
    expect(isPlayInterruption(null)).toBe(false);
    expect(isPlayInterruption('AbortError')).toBe(false);
  });
});
