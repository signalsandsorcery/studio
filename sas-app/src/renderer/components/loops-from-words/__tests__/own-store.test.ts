/** @jest-environment jsdom */
import { keepApart, ownPart } from '../own-store';

beforeEach(() => localStorage.clear());

test('a page with a store of its own sees, counts and clears nothing of the normal page', () => {
  localStorage.setItem('songs', 'theirs');
  const own = ownPart(localStorage);
  expect([own.getItem('songs'), own.length, own.key(0), Object.keys(own), 'songs' in own]).toEqual([null, 0, null, [], false]);
  own.setItem('songs', 'mine');
  own.more = 'too';
  expect([own.getItem('songs'), own.songs, own.length, Object.entries(own).sort()]).toEqual(['mine', 'mine', 2, [['more', 'too'], ['songs', 'mine']]]);
  delete own.more;
  expect(own.getItem('more')).toBeNull();
  own.clear();
  expect(own.length).toBe(0);
  expect(Object.entries(localStorage)).toEqual([['songs', 'theirs']]);
});

/** A window with the parts that a browser keeps things in, each noting the names it is asked for. */
function browser() {
  const names: string[] = [];
  class IDBFactory { open(name: string) { names.push(`open ${name}`); } deleteDatabase(name: string) { names.push(`delete ${name}`); } }
  class CacheStorage { async open(name: string) { names.push(`cache ${name}`); } }
  class StorageManager { async getDirectory() { return { getDirectoryHandle: async (name: string) => { names.push(`folder ${name}`); return name; } }; } }
  const page = {
    localStorage, sessionStorage, IDBFactory, CacheStorage, StorageManager, indexedDB: new IDBFactory(), location: { href: 'https://studio.test/studio/try/', origin: 'https://studio.test' },
    fetch: jest.fn(async (asked: string) => { names.push(`fetch ${asked}`); return { status: 200 }; }),
  };
  return { names, page, window: page as unknown as Window & typeof globalThis };
}

test('databases, files and caches get names of their own', async () => {
  const { names, page, window } = browser();
  keepApart(window);
  page.indexedDB.open('sounds');
  page.indexedDB.deleteDatabase('sounds');
  await new page.CacheStorage().open('packs');
  await expect(new page.StorageManager().getDirectory()).resolves.toBe('try');
  expect(names).toEqual(['open try:sounds', 'delete try:sounds', 'cache try:packs', 'folder try']);
});

test('the songs of an account are never asked for, and everything else is', async () => {
  const { names, window } = browser();
  Object.assign(globalThis, { Response: class { status: number; constructor(_: string, { status }: { status: number }) { this.status = status; } }, Request: class {} });
  keepApart(window);
  expect((await window.fetch('/v1/studio/projects')).status).toBe(404);
  expect((await window.fetch('https://studio.test/v1/studio/projects/a/commit?x=1', { method: 'POST' })).status).toBe(404);
  await window.fetch('/v1/studio/packs');
  await window.fetch('https://files.test/v1/studio/projects');
  expect(names).toEqual(['fetch /v1/studio/packs', 'fetch https://files.test/v1/studio/projects']);
});

test('a page whose store cannot be replaced does not open; one that may keep nothing does', () => {
  const { page, window } = browser();
  Object.defineProperty(page, 'localStorage', { value: localStorage, configurable: false });
  expect(() => keepApart(window)).toThrow();
  const blocked = browser();
  for (const name of ['localStorage', 'sessionStorage']) Object.defineProperty(blocked.page, name, { configurable: true, get: () => { throw Error('blocked'); } });
  expect(() => keepApart(blocked.window)).not.toThrow();
});
