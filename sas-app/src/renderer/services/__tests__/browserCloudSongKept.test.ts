/**
 * A song of the account is replaced as a whole by every commit. So nothing may be committed that lacks a part of it, and a song
 * whose data is missing in this browser is never shown, and never saved, as an empty one.
 */
import { pluginSnapshotKey } from '../browserPluginState';
import { plainError } from '../../../shared/plain-error';
import { projectStateKey } from '../browserProjectPersistence';
import { loadBrowserShim } from './loadBrowserShim';

interface Answer { success: boolean; projectId?: string; error?: string; localOnly?: boolean; filePath?: string; accountWarning?: string }
interface Api {
  binding: {
    newProject: (p: { name: string }) => Promise<Answer>;
    listProjects: () => Promise<Answer>;
    openProject: (id: string, unsaved?: 'keep' | 'account') => Promise<Answer & { unsavedHere?: { name: string } }>;
    saveProject: () => Promise<Answer>;
    saveProjectAs: () => Promise<Answer>;
    renameProject: (id: string, name: string) => Promise<Answer>;
    removeProject: (id: string) => Promise<Answer>;
  };
  projectBinding: {
    saveTempo: (bpm: number) => Promise<Answer>;
    createScene: (name?: string) => Promise<Answer>;
    getCurrentProject: () => Promise<{ project: { id: string; scenes: { name: string }[] } }>;
  };
  arrangement: {
    getView: () => Promise<{ data: { doc: { id: string; instances: Record<string, unknown> } } }>;
    applyOps: (id: string, ops: unknown[], label: string) => Promise<{ ok: boolean }>;
  };
  pluginHost: { invoke: (pid: string, method: string, args: unknown[]) => Promise<unknown> };
}
interface Commit { expected_generation: number; project: { bpm?: number }; scenes: { scenes: Record<string, { name: string }> }; mixer_graph: { plugin_snapshot?: { tracks: { name: string }[] } } }

const DRUMS = '@signalsandsorcery/drum-generator';
const reply = (status: number, body: unknown): Response => ({ ok: status < 300, status, json: async () => body }) as Response;

/** The gateway as far as these calls go: a commit replaces the whole song, and only on the generation it names. */
const cloud = new Map<string, { title: string; generation: number; last: Partial<Commit> }>();
let reachable = true;
let sendable = true;
let commits: Commit[] = [];
const gateway = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  if (!reachable) throw new TypeError('Failed to fetch');
  const [, id, commit] = /^\/v1\/studio\/projects(?:\/([^/]+))?(\/commit)?$/.exec(String(input)) ?? [];
  const method = (init?.method ?? 'GET').toUpperCase();
  const body = (init?.body ? JSON.parse(String(init.body)) : {}) as Commit & { title: string };
  const detail = (key: string) => {
    const song = cloud.get(key)!;
    return { ...song.last, meta: { id: key, title: song.title, current_generation: song.generation, updated_at: '2027-01-02T00:00:00Z' } };
  };
  if (!String(input).startsWith('/v1/studio/projects')) return reply(404, {});
  if (!id && method === 'POST') {
    const key = `cloud-${cloud.size + 1}`;
    cloud.set(key, { title: body.title, generation: 1, last: {} });
    return reply(201, detail(key));
  }
  if (!id) return reply(200, { projects: [...cloud.keys()].map((key) => detail(key).meta) });
  const song = cloud.get(id);
  if (!song) return reply(404, {});
  if (method === 'DELETE') { cloud.delete(id); return reply(200, { deleted: true }); }
  if (!commit) return reply(200, detail(id));
  if (!sendable) throw new TypeError('Failed to fetch');
  commits.push(body);
  if (body.expected_generation !== song.generation) return reply(409, {});
  song.generation += 1;
  song.last = body;
  return reply(200, { generation: song.generation });
};
const signedIn = (): void => localStorage.setItem('sas-auth_token', JSON.stringify('test-jwt-token'));
const lose = (id: string): void => { localStorage.removeItem(projectStateKey(id)); localStorage.removeItem(pluginSnapshotKey(id)); };
const trackNames = (id: string): string[] => cloud.get(id)?.last.mixer_graph?.plugin_snapshot?.tracks.map(({ name }) => name) ?? [];
const sceneNames = (id: string): string[] => Object.values(cloud.get(id)?.last.scenes?.scenes ?? {}).map(({ name }) => name);

const originalFetch = global.fetch;
let api: Api; let song: string; let toasts: string[];
const onToast = (event: Event): void => { toasts.push((event as CustomEvent<{ title: string }>).detail.title); };
/** The page starts again with what this browser has stored now. */
const reload = (): void => {
  const stored = Object.entries({ ...localStorage }) as [string, string][];
  jest.resetModules();
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  api = (require('./loadBrowserShim') as { loadBrowserShim: typeof loadBrowserShim }).loadBrowserShim<Api>(() => { for (const [key, text] of stored) localStorage.setItem(key, text); });
};

beforeEach(async () => {
  cloud.clear();
  commits = [];
  toasts = [];
  reachable = sendable = true;
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  global.fetch = jest.fn(gateway) as typeof fetch;
  window.addEventListener('sas:plugin-toast', onToast);
  jest.resetModules();
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  api = (require('./loadBrowserShim') as { loadBrowserShim: typeof loadBrowserShim }).loadBrowserShim<Api>(signedIn);
  song = (await api.binding.newProject({ name: 'Mine' })).projectId!;
  await api.projectBinding.createScene('Chorus');
  await api.pluginHost.invoke(DRUMS, 'createTrack', [{ name: 'Kick 1', role: 'kick' }]);
  await api.binding.saveProject();
  commits = [];
});
afterEach(() => { global.fetch = originalFetch; window.removeEventListener('sas:plugin-toast', onToast); jest.restoreAllMocks(); });

it('a new tempo is stored in the account with the tracks of the song', async () => {
  // With a second scene Lab locks the tempo.
  const one = (await api.binding.newProject({ name: 'One scene' })).projectId!;
  await api.pluginHost.invoke(DRUMS, 'createTrack', [{ name: 'Snare 1', role: 'snare' }]);
  await api.binding.saveProject();
  expect(trackNames(one)).toEqual(['Snare 1']);
  expect(await api.projectBinding.saveTempo(97)).toMatchObject({ success: true });
  expect(cloud.get(one)).toMatchObject({ generation: 3, last: { project: { bpm: 97 } } });
  expect(trackNames(one)).toEqual(['Snare 1']);
});

it('two saves at once are both stored, one after the other', async () => {
  const saved = await Promise.all([api.binding.saveProject(), api.binding.saveProject()]);
  expect(saved.map(({ filePath }) => filePath)).toEqual(['Cloud', 'Cloud']);
  expect(commits.map((one) => one.expected_generation)).toEqual([2, 3]);
});

describe('a song of the account whose data is missing here', () => {
  it('is not opened empty while the account cannot be reached, and opens whole when it can', async () => {
    const other = (await api.binding.newProject({ name: 'Other' })).projectId!;
    lose(song);
    reachable = false;
    const refused = await api.binding.openProject(song);
    expect(refused.success).toBe(false);
    expect(refused.error).toMatch(/account/);
    expect((await api.projectBinding.getCurrentProject()).project.id).toBe(other);
    expect(localStorage.getItem(projectStateKey(song))).toBeNull();
    reachable = true;
    expect((await api.binding.openProject(song)).success).toBe(true);
    expect((await api.projectBinding.getCurrentProject()).project.scenes.map(({ name }) => name)).toContain('Chorus');
  });

  it('still opens offline when its data is here', async () => {
    await api.binding.newProject({ name: 'Other' });
    reachable = false;
    expect((await api.binding.openProject(song)).success).toBe(true);
    expect((await api.projectBinding.getCurrentProject()).project.scenes.map(({ name }) => name)).toContain('Chorus');
  });

  it('is not opened in place of a deleted one', async () => {
    const here = (await api.binding.newProject({ name: 'Other' })).projectId!;
    await api.binding.newProject({ name: 'Third' });
    lose(here);
    const third = (await api.projectBinding.getCurrentProject()).project.id;
    expect((await api.binding.removeProject(third)).success).toBe(true);
    expect((await api.projectBinding.getCurrentProject()).project.id).toBe(song);
    expect(localStorage.getItem(projectStateKey(here))).toBeNull();
  });

  it('and that is open when the page starts: an edit stays here, the account keeps its song, and opening it again brings it back', async () => {
    lose(song);
    localStorage.removeItem('sas-web-plugin-state-v1');
    reload();
    await api.projectBinding.createScene('By mistake');
    reload(); // what is stored since is still not the song
    const kept = await api.binding.saveProject();
    expect(kept.filePath).not.toBe('Cloud');
    expect(kept.accountWarning).toMatch(/^The data of this song was missing/);
    expect(commits).toEqual([]);
    expect(sceneNames(song)).toContain('Chorus');
    expect((await api.binding.openProject(song)).success).toBe(true);
    expect((await api.projectBinding.getCurrentProject()).project.scenes.map(({ name }) => name)).toEqual(['Scene 1', 'Chorus']);
    expect((await api.binding.saveProject()).filePath).toBe('Cloud');
    expect(trackNames(song)).toContain('Kick 1');
  });
});

describe('what did not reach the account', () => {
  const elsewhere = (): void => { cloud.get(song)!.generation += 1; }; // saved in another browser

  it('a newer song in the account is not replaced; Save says so and names the way out, which works', async () => {
    elsewhere();
    await api.projectBinding.createScene('Mine only');
    const saved = await api.binding.saveProject();
    expect(saved).toMatchObject({ success: true, filePath: 'browser storage', accountNewer: true, accountWarning: expect.stringMatching(/newer version .* use Save As\./) });
    expect(plainError(saved.accountWarning!)).toBe(saved.accountWarning); // the page shows these very words
    expect(sceneNames(song)).not.toContain('Mine only');
    jest.spyOn(window, 'prompt').mockReturnValue('Mine too');
    const copy = await api.binding.saveProjectAs();
    expect(copy).toMatchObject({ success: true, filePath: 'Cloud' });
    expect(copy.accountWarning).toBeUndefined();
    expect(sceneNames(copy.projectId!)).toContain('Mine only');
    expect(trackNames(copy.projectId!)).toEqual(['Kick 1']);
  });

  it('a new tempo says it too', async () => {
    const one = (await api.binding.newProject({ name: 'One scene' })).projectId!;
    await api.binding.saveProject();
    cloud.get(one)!.generation += 1;
    expect(await api.projectBinding.saveTempo(97)).toMatchObject({ success: true, localOnly: true });
    expect(toasts).toEqual(['Saved in this browser only']);
  });

  it('without a connection, and without a sign-in, Save says that only this browser has it', async () => {
    reachable = false;
    expect((await api.binding.saveProject()).accountWarning).toMatch(/could not be reached/);
    reachable = true;
    expect((await api.binding.saveProject())).toMatchObject({ filePath: 'Cloud' });
    localStorage.removeItem('sas-auth_token');
    expect((await api.binding.saveProject()).accountWarning).toMatch(/not signed in/);
  });

  it('a copy that could not be sent is open here with everything, and the next Save sends it', async () => {
    sendable = false;
    jest.spyOn(window, 'prompt').mockReturnValue('Copy');
    const copy = await api.binding.saveProjectAs();
    expect(copy).toMatchObject({ success: true, filePath: 'browser storage', accountWarning: expect.stringMatching(/music could not be sent/) });
    expect((await api.projectBinding.getCurrentProject()).project.id).toBe(copy.projectId);
    sendable = true;
    expect(await api.binding.saveProject()).toMatchObject({ filePath: 'Cloud' });
    expect(sceneNames(copy.projectId!)).toContain('Chorus');
    expect(trackNames(copy.projectId!)).toEqual(['Kick 1']);
  });

  it('a song of another account whose data is not here keeps its place in the list when somebody renames it', async () => {
    await api.binding.newProject({ name: 'Other' });
    lose(song);
    cloud.delete(song);
    const size = cloud.size;
    const renamed = await api.binding.renameProject(song, 'New name');
    expect(renamed).toMatchObject({ success: false, error: expect.stringMatching(/not in the account that you are signed in with/) });
    expect(cloud.size).toBe(size);
    expect(JSON.parse(localStorage.getItem('sas-browser-projects')!).map(({ id }: { id: string }) => id)).toContain(song);
  });
});

describe('the account has a newer version of a song than this browser', () => {
  const scenesHere = async (): Promise<string[]> => (await api.projectBinding.getCurrentProject()).project.scenes.map(({ name }) => name);
  /** Another browser saves the song with one more scene. */
  const elsewhere = (): void => {
    const there = cloud.get(song)!;
    const { scenes } = there.last.scenes!;
    there.generation += 1;
    there.last = { ...there.last, scenes: { ...there.last.scenes, scenes: { ...scenes, there: Object.assign({}, Object.values(scenes)[0], { id: 'there', name: 'From elsewhere' }) } } };
  };
  const leave = async (): Promise<void> => { await api.binding.newProject({ name: 'Other' }); };

  it('opens it at once when nothing here is unsaved, also after the list of songs was shown', async () => {
    await leave();
    elsewhere();
    await api.binding.listProjects();
    expect(await api.binding.openProject(song)).toMatchObject({ success: true });
    expect(await scenesHere()).toEqual(['Scene 1', 'Chorus', 'From elsewhere']);
    expect((await api.binding.saveProject()).filePath).toBe('Cloud');
    expect(sceneNames(song)).toContain('From elsewhere');
  });

  it('asks before it replaces what was not saved, and changes nothing until it is told', async () => {
    await api.projectBinding.createScene('Mine only');
    await leave();
    elsewhere();
    await api.binding.listProjects();
    const before = JSON.stringify({ ...localStorage });
    expect(await api.binding.openProject(song)).toMatchObject({ success: false, cancelled: true, unsavedHere: { name: 'Mine' } });
    expect(JSON.stringify({ ...localStorage })).toBe(before);

    expect(await api.binding.openProject(song, 'keep')).toMatchObject({ success: true });
    expect(await scenesHere()).toEqual(['Scene 1', 'Chorus', 'Mine only']);
    expect(await api.binding.saveProject()).toMatchObject({ accountNewer: true }); // and the account keeps its own
    expect(sceneNames(song)).toContain('From elsewhere');

    await leave();
    expect(await api.binding.openProject(song)).toMatchObject({ unsavedHere: { name: 'Mine' } });
    expect(await api.binding.openProject(song, 'account')).toMatchObject({ success: true });
    expect(await scenesHere()).toEqual(['Scene 1', 'Chorus', 'From elsewhere']);
    await leave();
    elsewhere();
    expect(await api.binding.openProject(song)).toMatchObject({ success: true });
  });

  it('a browser from before this was kept asks only when the two differ, and a kept one never replaces the account', async () => {
    await leave();
    localStorage.removeItem('sas-account-prints-v1');
    await api.binding.listProjects();
    expect(await api.binding.openProject(song)).toMatchObject({ success: true });
    await leave();
    elsewhere();
    localStorage.removeItem('sas-account-prints-v1');
    localStorage.setItem('sas-remote-project-gens-v1', JSON.stringify({ [song]: cloud.get(song)!.generation })); // as the list used to note it
    reload();
    expect(await api.binding.openProject(song)).toMatchObject({ unsavedHere: { name: 'Mine' } });
    expect(await api.binding.openProject(song, 'keep')).toMatchObject({ success: true });
    expect(await api.binding.saveProject()).toMatchObject({ accountNewer: true });
    expect(sceneNames(song)).toContain('From elsewhere');
  });
});

describe('the arrangement that somebody made', () => {
  beforeAll(() => { globalThis.structuredClone ??= <T>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)) as T); });
  const places = async (): Promise<string[]> => Object.keys((await api.arrangement.getView()).data.doc.instances);
  /** Takes one of the two sections out of the song. */
  const edit = async (): Promise<void> => {
    const { id, instances } = (await api.arrangement.getView()).data.doc;
    expect(Object.keys(instances)).toHaveLength(2);
    expect(await api.arrangement.applyOps(id, [{ op: 'delete_instance', instanceId: Object.keys(instances)[0] }], 'Delete')).toMatchObject({ ok: true });
    expect(await places()).toHaveLength(1);
  };

  it('is in the account, and another browser opens it', async () => {
    await edit();
    const mine = await places();
    await api.binding.saveProject();
    await api.binding.newProject({ name: 'Other' });
    lose(song);
    expect(await api.binding.openProject(song)).toMatchObject({ success: true });
    expect(await places()).toEqual(mine);
  });

  it('stays here when the newer version was saved by a Lab that did not send it', async () => {
    await edit();
    const mine = await places();
    await api.binding.saveProject();
    await api.binding.newProject({ name: 'Other' });
    const there = cloud.get(song)!;
    there.generation += 1;
    const { active_scene_id: active, scenes } = there.last.scenes as unknown as Record<string, unknown>;
    there.last = { ...there.last, scenes: { active_scene_id: active, scenes } as never };
    expect(await api.binding.openProject(song)).toMatchObject({ success: true });
    expect(await places()).toEqual(mine);
  });
});
