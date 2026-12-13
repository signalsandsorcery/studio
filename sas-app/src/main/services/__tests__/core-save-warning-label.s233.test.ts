/**
 * @jest-environment node
 *
 * #233 item 10 follow-up: a save warning's toast names the slot for people (its track or scene bus and its place in
 * the chain, from the held document) instead of the core's slot id; the warning itself is never changed (D-499).
 */
import { describe, expect, it, jest } from '@jest/globals';

let mockMalformed = false;
jest.mock('../core-document-runtime', () => ({
  activeCoreDocument: (): unknown => mockMalformed ? { doc: { project: { decks: [{ scenes: null }] } } } : ({
    doc: {
      project: {
        decks: [
          {
            scenes: [
              {
                name: 'Verse',
                tracks: [{ name: 'Bass', chain: [{ id: 's0' }, { id: 's1' }] }],
                buses: [{ generatorType: 'drums', chain: [{ id: 'b0' }] }],
              },
            ],
          },
        ],
      },
    },
  }),
}));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));

import { saveWarningSlotLabel, saveWarningWords } from '../core-project-session';

const said = (slot: string): string =>
  `The saved state of plugin slot ${slot} does not include its latest parameter edits (x); they are kept in memory: play the scene for a moment, or save again`;

describe('#233 item 10: the save warning toast names the slot', () => {
  it('names a track slot and a bus slot by their place; an unknown slot keeps the core words', () => {
    expect(saveWarningSlotLabel('s1')).toBe('plugin 2 on track "Bass"');
    expect(saveWarningSlotLabel('b0')).toBe('plugin 1 on the drums bus of scene "Verse"');
    expect(saveWarningSlotLabel('zz')).toBeNull();
    expect(saveWarningWords({ code: 'SAVE_EDITS_PENDING', slotId: 's1', message: said('s1') })).toBe(
      'The saved state of plugin 2 on track "Bass" does not include its latest parameter edits (x); they are kept in memory: play the scene for a moment, or save again'
    );
    expect(saveWarningWords({ code: 'SAVE_EDITS_PENDING', slotId: 'zz', message: said('zz') })).toBe(said('zz'));
    expect(saveWarningWords({ code: 'SOMETHING' })).toBe('SOMETHING');
  });
});

describe('#233 item 10: a malformed held document never breaks a save warning', () => {
  it('names nothing and keeps the core words, without throwing', () => {
    mockMalformed = true;
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(saveWarningSlotLabel('s1')).toBeNull();
      expect(saveWarningWords({ code: 'SAVE_EDITS_PENDING', slotId: 's1', message: said('s1') })).toBe(said('s1'));
    } finally {
      mockMalformed = false;
    }
  });
});

