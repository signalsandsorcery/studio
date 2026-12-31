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

  it('re-keys a visitor browser-default song with tracks when the account already has browser-default', () => {
    put(GUEST, {
      'sas-browser-projects': [{ id: 'browser-default', name: 'Mobile Sketch' }],
      'sas-browser-active-project': 'browser-default',
      'sas_browser_project_state::browser-default': {
        projectId: 'browser-default',
        bpm: 130,
        activeSceneId: 'scene-1',
        scenes: { 'scene-1': { id: 'scene-1', name: 'Scene 1', bars: 8, genre: 'techno', contractPrompt: 'Techno minor chords' } },
      },
      [TRACKS]: { tracks: [{ id: 'hat-1', role: 'hat' }], kv: { 'track:hat-1:prompt': 'high hats' }, settings: {}, projectId: 'browser-default' },
    });
    put(ANNA, {
      'sas-browser-projects': [{ id: 'browser-default', name: 'Starter Project' }],
      'sas-browser-active-project': 'browser-default',
      'sas_browser_project_state::browser-default': { projectId: 'browser-default', bpm: 120, scenes: { 'scene-1': { id: 'scene-1' } } },
      [TRACKS]: { tracks: [], kv: {}, settings: { theme: 'dark' }, projectId: 'browser-default' },
    });
    noteVisitorSignsIn();
    expect(bring()).toBe('brought');

    const annaProjects = read('sas-browser-projects') as Array<{ id: string; name: string }>;
    expect(annaProjects).toHaveLength(2);
    expect(annaProjects[0].id).toBe('browser-default');
    const importedId = annaProjects[1].id;
    expect(importedId).toMatch(/^browser-[0-9a-f-]{36}$/);
    expect(annaProjects[1].name).toBe('Mobile Sketch');
    expect(localStorage.getItem(`${ANNA}sas-browser-active-project`)).toBe(importedId);
    expect(read(TRACKS)).toEqual({
      tracks: [{ id: 'hat-1', role: 'hat' }],
      kv: { 'track:hat-1:prompt': 'high hats' },
      settings: { theme: 'dark' },
      projectId: importedId,
    });
    expect(read(`sas_browser_project_state::${importedId}`)).toMatchObject({
      projectId: importedId,
      bpm: 130,
    });
    expect(Object.keys(localStorage).filter((key) => key.startsWith(GUEST))).toEqual([]);
  });

  it('drops an untouched visitor browser-default stub cleanly when signing into an existing account', () => {
    put(GUEST, {
      'sas-browser-projects': [{ id: 'browser-default', name: 'Starter Project' }],
      'sas-browser-active-project': 'browser-default',
      'sas_browser_project_state::browser-default': {
        projectId: 'browser-default',
        bpm: 120,
        beatsPerBar: 4,
        activeSceneId: 'scene-1',
        scenes: {
          'scene-1': {
            id: 'scene-1',
            name: 'Scene 1',
            genre: 'Electronic',
            contractPrompt: 'Starter groove in C major',
            key: { tonic: 'C', mode: 'major' },
            bars: 4,
            timeSignature: '4/4',
          },
        },
      },
      [TRACKS]: { tracks: [], kv: {}, settings: {}, projectId: 'browser-default' },
    });
    put(ANNA, {
      'sas-browser-projects': [{ id: 'browser-default', name: 'Hers' }],
      'sas-browser-active-project': 'browser-default',
      [TRACKS]: { tracks: [{ id: 'her-synth' }], kv: {}, settings: {}, projectId: 'browser-default' },
    });
    noteVisitorSignsIn();
    expect(bring()).toBe('none');
    expect(read('sas-browser-projects')).toEqual([{ id: 'browser-default', name: 'Hers' }]);
    expect(read(TRACKS)).toEqual({ tracks: [{ id: 'her-synth' }], kv: {}, settings: {}, projectId: 'browser-default' });
    expect(Object.keys(localStorage).filter((key) => key.startsWith(GUEST))).toEqual([]);
  });

  it('preserves account browser-default tracks and KV when guest has untouched starter open alongside another song', () => {
    put(GUEST, {
      'sas-browser-projects': [
        { id: 'browser-default', name: 'Starter Project' },
        { id: 'browser-2', name: 'Guest B' },
      ],
      'sas-browser-active-project': 'browser-default',
      'sas_browser_project_state::browser-default': {
        projectId: 'browser-default',
        bpm: 120,
        scenes: { 'scene-1': { id: 'scene-1', name: 'Scene 1', genre: 'Electronic', contractPrompt: 'Starter groove in C major', key: { tonic: 'C', mode: 'major' }, bars: 4, timeSignature: '4/4' } },
      },
      'sas_browser_project_state::browser-2': { projectId: 'browser-2', bpm: 128, scenes: { s1: { id: 's1' } } },
      [TRACKS]: { tracks: [], kv: {}, settings: {}, projectId: 'browser-default' },
      [`${TRACKS}::browser-2`]: { tracks: [{ id: 'g-drum' }], kv: { kit: '808' } },
    });
    put(ANNA, {
      'sas-browser-projects': [{ id: 'browser-default', name: 'Hers' }],
      'sas-browser-active-project': 'browser-default',
      [TRACKS]: { tracks: [{ id: 'her-synth' }], kv: { patch: 'warm-pad' }, settings: { theme: 'dark' }, projectId: 'browser-default' },
    });
    noteVisitorSignsIn();
    expect(bring()).toBe('brought');
    expect(read(`${TRACKS}::browser-default`)).toEqual({
      tracks: [{ id: 'her-synth' }],
      kv: { patch: 'warm-pad' },
    });
    expect(localStorage.getItem(`${ANNA}sas-browser-active-project`)).toBe('browser-2');
    expect(read(TRACKS)).toEqual({
      tracks: [{ id: 'g-drum' }],
      kv: { kit: '808' },
      settings: { theme: 'dark' },
      projectId: 'browser-2',
    });
    expect(Object.keys(localStorage).filter((key) => key.startsWith(GUEST))).toEqual([]);
  });

  it('re-keys guest browser-default when only chords were edited', () => {
    put(GUEST, {
      'sas-browser-projects': [{ id: 'browser-default', name: 'Starter Project' }],
      'sas-browser-active-project': 'browser-default',
      'sas_browser_project_state::browser-default': {
        projectId: 'browser-default',
        bpm: 120,
        scenes: {
          'scene-1': {
            id: 'scene-1',
            name: 'Scene 1',
            genre: 'Electronic',
            contractPrompt: 'Starter groove in C major',
            key: { tonic: 'C', mode: 'major' },
            bars: 4,
            timeSignature: '4/4',
            chords: Array(4).fill('D:min').concat(Array(4).fill('G:7'), Array(4).fill('C:maj7'), Array(4).fill('A:min7')),
          },
        },
      },
      [TRACKS]: { tracks: [], kv: {}, settings: {}, projectId: 'browser-default' },
    });
    put(ANNA, { 'sas-browser-projects': [{ id: 'browser-default', name: 'Hers' }] });
    noteVisitorSignsIn();
    expect(bring()).toBe('brought');
    const projects = read('sas-browser-projects') as Array<{ id: string }>;
    expect(projects).toHaveLength(2);
    expect(projects[1].id).toMatch(/^browser-[0-9a-f-]{36}$/);
  });

  it('re-keys guest browser-default when only project name was renamed', () => {
    put(GUEST, {
      'sas-browser-projects': [{ id: 'browser-default', name: 'Midnight Idea' }],
      'sas-browser-active-project': 'browser-default',
      [TRACKS]: { tracks: [], kv: {}, settings: {}, projectId: 'browser-default' },
    });
    put(ANNA, { 'sas-browser-projects': [{ id: 'browser-default', name: 'Hers' }] });
    noteVisitorSignsIn();
    expect(bring()).toBe('brought');
    const projects = read('sas-browser-projects') as Array<{ id: string; name: string }>;
    expect(projects).toHaveLength(2);
    expect(projects[1].name).toBe('Midnight Idea');
  });

  it('re-keys guest browser-default when only arrangement was customized', () => {
    put(GUEST, {
      'sas-browser-projects': [{ id: 'browser-default', name: 'Starter Project' }],
      'sas-browser-active-project': 'browser-default',
      'sas_browser_project_state::browser-default': {
        projectId: 'browser-default',
        bpm: 120,
        scenes: { 'scene-1': { id: 'scene-1', name: 'Scene 1', bars: 4, timeSignature: '4/4' } },
        arrangement: { id: 'auto-browser-default', projectId: 'browser-default', instances: { a: { sceneId: 'scene-1' }, b: { sceneId: 'scene-1' } } },
        arrangementEdited: true,
      },
      [TRACKS]: { tracks: [], kv: {}, settings: {}, projectId: 'browser-default' },
    });
    put(ANNA, { 'sas-browser-projects': [{ id: 'browser-default', name: 'Hers' }] });
    noteVisitorSignsIn();
    expect(bring()).toBe('brought');
    const projects = read('sas-browser-projects') as Array<{ id: string }>;
    expect(projects).toHaveLength(2);
  });

  it('rolls back untouched on quota refusal and succeeds on retry when space is freed', () => {
    put(GUEST, {
      'sas-browser-projects': [
        { id: 'browser-default', name: 'Starter Project' },
        { id: 'browser-2', name: 'Guest B' },
      ],
      'sas-browser-active-project': 'browser-default',
      'sas_browser_project_state::browser-2': { projectId: 'browser-2', bpm: 120, scenes: { s1: { id: 's1' } } },
      [TRACKS]: { tracks: [], kv: {}, settings: {}, projectId: 'browser-default' },
      [`${TRACKS}::browser-2`]: { tracks: [{ id: 'g-1' }], kv: {} },
    });
    put(ANNA, {
      'sas-browser-projects': [{ id: 'browser-default', name: 'Hers' }],
      'sas-browser-active-project': 'browser-default',
      [TRACKS]: { tracks: [{ id: 'her-1' }], kv: { k: 'v' }, settings: {}, projectId: 'browser-default' },
    });
    noteVisitorSignsIn();
    const before = all();
    const origSet = Storage.prototype.setItem;
    const spy = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === `${ANNA}${TRACKS}::browser-2`) throw new DOMException('full', 'QuotaExceededError');
      origSet.call(this, key, value);
    });
    expect(bring()).toBe('kept');
    expect(all()).toEqual(before);
    spy.mockRestore();
    expect(bring()).toBe('brought');
    expect(read(`${TRACKS}::browser-default`)).toEqual({ tracks: [{ id: 'her-1' }], kv: { k: 'v' } });
    expect(read(TRACKS)).toMatchObject({ tracks: [{ id: 'g-1' }], projectId: 'browser-2' });
  });
});
