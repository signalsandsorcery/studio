/** Files the browser keeps for the app: OPFS, or IndexedDB where a private window refuses OPFS. */
export interface ByteStore {
  /** Keeps the bytes under `name`, committed when it resolves. Says which storage holds them. */
  write(name: string, bytes: ArrayBuffer): Promise<'opfs' | 'idb'>;
  read(name: string, storage: 'opfs' | 'idb'): Promise<Blob>;
  has(name: string, storage: 'opfs' | 'idb'): Promise<boolean>;
  remove(name: string, storage: 'opfs' | 'idb'): Promise<void>;
  /** The names in OPFS and when each was written. A private window's files go with the window. */
  written(): Promise<{ name: string; at: number }[]>;
}

export function createByteStore(directory: string): ByteStore {
  // IndexedDB stores the bytes, never the document-bound object URL. Wait for the commit, not just put().onsuccess.
  async function indexed<T>(
    mode: IDBTransactionMode, request: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open(directory, 1);
      open.onupgradeneeded = () => open.result.createObjectStore('wav');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction('wav', mode);
        tx.onabort = () => reject(tx.error ?? Error('Storage transaction aborted'));
        const op = request(tx.objectStore('wav'));
        tx.oncomplete = () => resolve(op.result);
      });
    } finally {
      db.close();
    }
  }
  async function folder(): Promise<FileSystemDirectoryHandle> {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle(directory);
  }

  const store: ByteStore = {
    async write(name, bytes) {
      let root: FileSystemDirectoryHandle | undefined;
      try {
        root = await navigator.storage?.getDirectory?.();
      } catch (error) {
        if (
          !(error instanceof DOMException) ||
          !['UnknownError', 'NotSupportedError', 'SecurityError', 'NotAllowedError', 'InvalidStateError'].includes(error.name)
        ) {
          throw error;
        }
      }
      if (!root) {
        await indexed('readwrite', s => s.put(bytes, name));
        return 'idb';
      }
      // Once OPFS opens, fall back to IndexedDB only if createWritable is unavailable/refused on mobile browsers;
      // always propagate quota exhaustion so the musician gets a clear storage-full notice.
      const dir = await root.getDirectoryHandle(directory, { create: true });
      const file = await dir.getFileHandle(name + '.wav', { create: true });
      if (typeof file.createWritable !== 'function') {
        await indexed('readwrite', s => s.put(bytes, name));
        return 'idb';
      }
      let writer: FileSystemWritableFileStream;
      try {
        writer = await file.createWritable();
      } catch (error) {
        if (
          error instanceof DOMException &&
          ['NotSupportedError', 'SecurityError', 'NotAllowedError', 'NoModificationAllowedError', 'InvalidStateError'].includes(error.name)
        ) {
          await indexed('readwrite', s => s.put(bytes, name));
          return 'idb';
        }
        throw error;
      }
      try {
        await writer.write(bytes);
        await writer.close();
      } catch (error) {
        await writer.abort().catch(() => undefined);
        throw error;
      }
      return 'opfs';
    },
    async read(name, storage) {
      if (storage === 'idb') {
        const bytes: unknown = await indexed('readonly', s => s.get(name));
        if (!(bytes instanceof ArrayBuffer)) throw Error('The frozen sound of this track is not in this browser any more. Unfreeze it, then freeze it again.');
        return new Blob([bytes], { type: 'audio/wav' });
      }
      return (await (await folder()).getFileHandle(name + '.wav')).getFile();
    },
    async has(name, storage) {
      if (storage === 'idb') return (await indexed('readonly', s => s.count(name))) > 0;
      return (await store.read(name, storage)).size > 44;
    },
    async remove(name, storage) {
      if (storage === 'idb') await indexed('readwrite', s => s.delete(name));
      else await (await folder()).removeEntry(name + '.wav');
    },
    async written() {
      const found: { name: string; at: number }[] = [];
      const dir = await folder() as FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> };
      for await (const entry of dir.values()) {
        if (entry.kind !== 'file' || !entry.name.endsWith('.wav')) continue;
        found.push({ name: entry.name.slice(0, -4), at: (await (entry as FileSystemFileHandle).getFile()).lastModified });
      }
      return found;
    },
  };
  return store;
}
