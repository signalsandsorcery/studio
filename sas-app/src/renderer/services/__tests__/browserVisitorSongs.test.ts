import { bringVisitorSongs, noteVisitorSignsIn } from '../browserVisitorSongs';

const [GUEST, ANNA] = ['studio:v2:guest:', 'studio:v2:user:anna:'];
const TRACKS = 'sas-web-plugin-state-v1';
const put = (scope: string, values: Record<string, unknown>): void => {
  for (const [key, value] of Object.entries(values)) localStorage.setItem(scope + key, typeof value === 'string' ? value : JSON.stringify(value));
};
const all = (): Record<string, string> => Object.fromEntries(Object.entries({ ...localStorage }).sort());
const read = (key: string): unknown => JSON.parse(localStorage.getItem(ANNA + key) ?? 'null');
const visitor = {
  'sas-browser-projects': [{ id: 'browser-1', name: 'Rain' }, { id: 'browser-2', name: 'Older' }],
  'sas-browser-active-project': 'browser-1',
  'sas-browser-writer-revision': 'r1',
  'sas_browser_project_state::browser-1': { scenes: { a: {} } },
  'sas_browser_project_state::browser-2': { scenes: { b: {} } },
  [TRACKS]: { tracks: [{ id: 't1' }], kv: { x: 1 }, settings: {}, projectId: 'browser-1' },
  [`${TRACKS}::browser-1`]: { tracks: [], kv: {} },
  [`${TRACKS}::browser-2`]: { tracks: [{ id: 't2' }], kv: {} },
  'sas-samples-v1': [{ id: 's1' }, { id: 's2' }],
  'sas-own-samples-v1': { packs: [{ kind: 'drums', slug: 'mine', files: [1] }], learned: { drums: { a: 1 } } },
  'sas-auth_token': 'secret',
  'sas-theme': 'dark',
};
const bring = (): string => bringVisitorSongs(GUEST, ANNA);

beforeEach(() => { localStorage.clear(); jest.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

it('the songs go to whoever signs in from the page that made them, open ones as they are heard', () => {
  put(GUEST, visitor);
  noteVisitorSignsIn();
  expect(bring()).toBe('brought');
  expect(read('sas-browser-projects')).toEqual(visitor['sas-browser-projects']);
  expect(localStorage.getItem(`${ANNA}sas-browser-active-project`)).toBe('browser-1');
  expect(read(`${TRACKS}::browser-1`)).toEqual({ tracks: [{ id: 't1' }], kv: { x: 1 } });      // not its older save
  expect(read(TRACKS)).toEqual(visitor[TRACKS]);
  expect(read(`${TRACKS}::browser-2`)).toEqual({ tracks: [{ id: 't2' }], kv: {} });
  expect(read('sas_browser_project_state::browser-2')).toEqual({ scenes: { b: {} } });
  expect(localStorage.getItem(`${ANNA}sas-auth_token`)).toBeNull();
  expect(Object.keys(localStorage).filter((key) => !key.startsWith(ANNA))).toEqual([]);         // nothing is left for the next visitor
  expect(bring()).toBe('none');
});

it('the account keeps its own songs, sounds and settings, and the song it had open', () => {
  put(GUEST, visitor);
  put(ANNA, {
    'sas-browser-projects': [{ id: 'p1', name: 'Hers' }],
    'sas-browser-active-project': 'p1',
    [TRACKS]: { tracks: [{ id: 'new' }], kv: {}, settings: { a: 1 }, projectId: 'p1' },
    [`${TRACKS}::p1`]: { tracks: [{ id: 'old' }], kv: {} },
    'sas-samples-v1': [{ id: 's1', name: 'hers' }],
    'sas-own-samples-v1': { packs: [{ kind: 'drums', slug: 'mine', files: [2] }, { kind: 'instruments', slug: 'mine', files: [3] }], learned: {} },
    'sas-theme': 'light',
  });
  noteVisitorSignsIn();
  expect(bring()).toBe('brought');
  expect(read('sas-browser-projects')).toEqual([{ id: 'p1', name: 'Hers' }, ...visitor['sas-browser-projects']]);
  expect(read(`${TRACKS}::p1`)).toEqual({ tracks: [{ id: 'new' }], kv: {} });
  expect(read(TRACKS)).toEqual({ tracks: [{ id: 't1' }], kv: { x: 1 }, settings: { a: 1 }, projectId: 'browser-1' });
  expect(read('sas-samples-v1')).toEqual([{ id: 's1', name: 'hers' }, { id: 's2' }]);
  expect((read('sas-own-samples-v1') as { packs: unknown[] }).packs).toHaveLength(2);
  expect(localStorage.getItem(`${ANNA}sas-theme`)).toBe('light');
});

it('a sign-in from anywhere else, or long after, moves nothing', () => {
  put(GUEST, visitor);
  const before = all();
  expect(bring()).toBe('none');
  noteVisitorSignsIn();
  jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60_000);
  expect(bring()).toBe('none');
  expect(all()).toEqual(before);
});

describe('all or nothing', () => {
  const unmoved = (): void => {
    const before = all();
    expect(bring()).toBe('kept');
    expect(all()).toEqual(before);
  };
  it('when the browser has no room', () => {
    put(GUEST, visitor);
    put(ANNA, { 'sas-browser-projects': [{ id: 'p1' }], 'sas-samples-v1': [{ id: 'hers' }] });
    noteVisitorSignsIn();
    const write = Storage.prototype.setItem;
    let room = 5;
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (localStorage.getItem(key) === null && key.startsWith(ANNA) && room-- <= 0 && !/projects|samples-v1/.test(key)) throw new DOMException('full', 'QuotaExceededError');
      write.call(this, key, value);
    });
    unmoved();
  });
  it('when a list or a song cannot be read', () => {
    put(GUEST, visitor);
    put(ANNA, { 'sas-browser-projects': '{damaged' });
    noteVisitorSignsIn();
    unmoved();
    localStorage.removeItem(`${ANNA}sas-browser-projects`);
    put(GUEST, { [TRACKS]: 'damaged' });
    unmoved();
  });
  it('when both have a song with one id', () => {
    put(GUEST, visitor);
    put(ANNA, { 'sas-browser-projects': [{ id: 'browser-1', name: 'another' }] });
    noteVisitorSignsIn();
    unmoved();
  });
});
