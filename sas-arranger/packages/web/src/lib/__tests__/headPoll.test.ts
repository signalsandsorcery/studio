/** The head poll (S-199): 5 s while the page is seen, 60 s while hidden. */
import { describe, expect, it } from 'vitest';

import { headPollMs } from '../headPoll';

describe('headPollMs', () => {
  it('5 s visible, 60 s hidden (and visible when unknown)', () => {
    expect([headPollMs('visible'), headPollMs('hidden'), headPollMs(undefined)]).toEqual([5_000, 60_000, 5_000]);
  });
});
