import { afterEach, describe, expect, it } from '@jest/globals';
import {
  __resetDocumentDirtyForTesting, documentSaveMark, getDocumentDirtyState, handleDomainEvent,
  markDocumentClean, markDocumentDirty, setDocumentDirtyBroadcaster,
} from '../document-dirty-service';

describe('panel ordering is a UI preference', () => {
  afterEach(__resetDocumentDirtyForTesting);

  it.each([true, false])('leaves the document and save generation alone when dirty=%s', dirty => {
    markDocumentClean('demo');
    if (dirty) markDocumentDirty();
    const mark = documentSaveMark();
    const changes: boolean[] = [];
    setDocumentDirtyBroadcaster(state => changes.push(state.dirty));
    handleDomainEvent({ type: 'panel:order-changed', payload: { order: ['two', 'one'] } });
    expect(getDocumentDirtyState()).toEqual({ projectId: 'demo', dirty });
    expect(documentSaveMark()).toBe(mark);
    expect(changes).toEqual([]);
  });
});
