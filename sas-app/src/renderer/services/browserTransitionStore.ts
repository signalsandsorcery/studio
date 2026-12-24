/** The transitions that were made, in this browser: their sounds as files, and for each project a list of them. */
import type { TransitionStore } from '../../shared/sasplay/transition-book';
import { createByteStore, type ByteStore } from './browserByteStore';
import { browserStorageKey } from './browserClerkLoader';

const listKey = (projectId: string): string => browserStorageKey(`sas-transitions:${projectId}`);
const placeOf = (place: string): 'opfs' | 'idb' => (place === 'idb' ? 'idb' : 'opfs');

export function browserTransitionStore(files: ByteStore = createByteStore('sas-transitions')): TransitionStore {
  return {
    index: async (projectId) => localStorage.getItem(listKey(projectId)),
    keepIndex: async (projectId, text) => {
      try {
        localStorage.setItem(listKey(projectId), text);
      } catch (error) {
        // They are in the page still, and were paid for: a full browser takes away the reload only.
        console.warn('[transitions] the list could not be kept', error);
      }
    },
    write: (name, bytes) => files.write(name, bytes.slice().buffer),
    read: async (name, place) => {
      const file = await files.read(name, placeOf(place)).catch(() => { throw Error('This transition is not in this browser any more. Make another one.'); });
      return new Uint8Array(await file.arrayBuffer());
    },
    remove: (name, place) => files.remove(name, placeOf(place)),
  };
}
