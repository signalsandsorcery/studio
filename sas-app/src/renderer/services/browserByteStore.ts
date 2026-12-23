/** Files the browser keeps for the app: OPFS, or IndexedDB where a private window refuses OPFS. */
export interface ByteStore {
  /** Keeps the bytes under `name`, committed when it resolves. Says which storage holds them. */
  write(name: string, bytes: ArrayBuffer): Promise<'opfs' | 'idb'>;
  read(name: string, storage: 'opfs' | 'idb'): Promise<Blob>;
  has(name: string, storage: 'opfs' | 'idb'): Promise<boolean>;
  remove(name: string, storage: 'opfs' | 'idb'): Promise<void>;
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
        if (!(error instanceof DOMException) || !['UnknownError', 'NotSupportedError'].includes(error.name)) throw error;
      }
      if (!root) {
        await indexed('readwrite', s => s.put(bytes, name));
        return 'idb';
      }
      // Once OPFS opens, propagate any write failure, including quota exhaustion.
      const dir = await root.getDirectoryHandle(directory, { create: true });
      const file = await dir.getFileHandle(name + '.wav', { create: true });
      const writer = await file.createWritable();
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
        if (!(bytes instanceof ArrayBuffer)) throw Error('Missing WAV in browser storage');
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
  };
  return store;
}
