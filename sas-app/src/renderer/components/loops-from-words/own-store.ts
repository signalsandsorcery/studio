/**
 * Keeps a page for trying a panel apart from the normal one. Both have the same address up to the folder, so a browser gives
 * them one store: each would show the other's songs, change them, and clear away the other's sounds. Here everything the page
 * stores gets a name of its own, and the songs of an account, which are on the server, are out of its reach: what is made on
 * this page stays in this browser. Only the word that a page is playing still reaches the other, so that both never sound at once.
 */
const OWN = 'try:';
const FOLDER = 'try';
const SONGS = '/v1/studio/projects';

/** The part of `store` whose names begin with OWN, as a store that knows nothing of the rest. */
export function ownPart(store: Storage): Storage {
  const names = (): string[] => Object.keys(store).filter((name) => name.startsWith(OWN)).map((name) => name.slice(OWN.length));
  const calls: Record<string, unknown> = {
    getItem: (name: string) => store.getItem(OWN + name),
    setItem: (name: string, value: string) => store.setItem(OWN + name, value),
    removeItem: (name: string) => store.removeItem(OWN + name),
    key: (at: number) => names()[at] ?? null,
    clear: () => { for (const name of names()) store.removeItem(OWN + name); },
  };
  const read = (name: string | symbol): unknown => {
    if (typeof name === 'symbol') return undefined;
    if (name === 'length') return names().length;
    return calls[name] ?? store.getItem(OWN + name) ?? undefined;
  };
  return new Proxy({}, {
    get: (_, name) => read(name),
    set: (_, name, value) => { store.setItem(OWN + String(name), String(value)); return true; },
    has: (_, name) => read(name) !== undefined,
    deleteProperty: (_, name) => { store.removeItem(OWN + String(name)); return true; },
    ownKeys: names,
    getOwnPropertyDescriptor: (_, name) => {
      const value = typeof name === 'string' ? store.getItem(OWN + name) : null;
      return value === null ? undefined : { value, writable: true, enumerable: true, configurable: true };
    },
  }) as Storage;
}

/** Throws where a part of the store cannot be replaced: such a page must not open. */
export function keepApart(page: Window & typeof globalThis): void {
  for (const name of ['localStorage', 'sessionStorage'] as const) {
    let store: Storage;
    try { store = page[name]; } catch { continue; } // This browser keeps nothing for the page, and the page says so.
    const own = ownPart(store);
    Object.defineProperty(page, name, { configurable: true, get: () => own });
    if (page[name] !== own) throw Error(`This page cannot be kept apart from the normal one: ${name}.`);
  }
  if (page.indexedDB) {
    const { open, deleteDatabase } = page.indexedDB;
    page.IDBFactory.prototype.open = function (name, version) { return open.call(this, OWN + name, version); };
    page.IDBFactory.prototype.deleteDatabase = function (name) { return deleteDatabase.call(this, OWN + name); };
  }
  if (page.CacheStorage) {
    const { open } = page.CacheStorage.prototype;
    page.CacheStorage.prototype.open = function (name) { return open.call(this, OWN + name); };
  }
  if (page.StorageManager?.prototype.getDirectory) {
    const { getDirectory } = page.StorageManager.prototype;
    page.StorageManager.prototype.getDirectory = async function () {
      return (await getDirectory.call(this)).getDirectoryHandle(FOLDER, { create: true });
    };
  }
  const { fetch } = page;
  page.fetch = (asked, init) => {
    const { origin, pathname } = new URL(asked instanceof Request ? asked.url : String(asked), page.location.href);
    const songs = origin === page.location.origin && (pathname === SONGS || pathname.startsWith(`${SONGS}/`));
    return songs ? Promise.resolve(new Response('{}', { status: 404 })) : fetch.call(page, asked, init);
  };
}
