/**
 * @jest-environment node
 *
 * S-711 r3 (NIT): the request writer counts a stem render's enabled External slots from the scene the request names;
 * a track that is not in that scene (or no document) is null, which the guard refuses.
 */
const mockDoc: { value: unknown } = { value: null };
jest.mock('../../main/services/core-document-runtime', () => ({
  activeCoreDocument: (): unknown => mockDoc.value,
}));

import { trialOpenDocumentEnabledExternals } from '../engine-client-core';

const slot = (type: string, enabled: boolean): Record<string, unknown> => ({ type, id: `${type}-${String(enabled)}`, enabled, fields: {} });

beforeEach(() => {
  mockDoc.value = {
    doc: {
      project: {
        decks: [
          { scenes: [{ id: 'sA', tracks: [{ id: 't1', chain: [slot('external', true), slot('external', false), slot('builtin', true)] }] }] },
          { scenes: [{ id: 'sB', tracks: [{ id: 't2', chain: [slot('external', true), slot('external', true)] }] }] },
        ],
      },
    },
  };
});

describe('trialOpenDocumentEnabledExternals', () => {
  it('counts the enabled External slots of the track in the named scene', () => {
    expect(trialOpenDocumentEnabledExternals('sA', 't1')).toBe(1);
    expect(trialOpenDocumentEnabledExternals('sB', 't2')).toBe(2);
  });
  it('a track of another scene, an unknown scene or track, or no document: null', () => {
    expect(trialOpenDocumentEnabledExternals('sA', 't2')).toBeNull();
    expect(trialOpenDocumentEnabledExternals('sB', 't1')).toBeNull();
    expect(trialOpenDocumentEnabledExternals('sX', 't1')).toBeNull();
    mockDoc.value = null;
    expect(trialOpenDocumentEnabledExternals('sA', 't1')).toBeNull();
  });
});
