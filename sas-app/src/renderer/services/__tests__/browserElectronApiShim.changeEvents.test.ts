/**
 * #683 item 3f: a call on the page API that changes the document tells the renderer, on the channels Desktop's
 * handlers send on. Every case goes through the real shim.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { loadBrowserShim } from './loadBrowserShim';

const SYNTH = '@signalsandsorcery/synth-generator';
const DOCUMENT_CHANGED = 'core:document-changed';

interface DomainEvent { type: string; timestamp: number; payload: { projectId: string; seq: number; fromSeq: number; scope: string[] } }
interface ToolExecuted { action: string; result: unknown; timestamp: number }
interface Answer { success: boolean; id?: string; error?: string }
interface ShimApi {
  events: { onDomainEvent(type: string | ((event: DomainEvent) => void), cb?: (event: DomainEvent) => void): () => void };
  mutations: { onToolExecuted(cb: (data: ToolExecuted) => void): () => void };
  pluginHost: {
    invoke(pluginId: string, method: string, args?: unknown[], sceneId?: string | null): Promise<unknown>;
    subscribe(pluginId: string, eventName: string, cb: (...args: unknown[]) => void): () => void;
  };
  projectBinding: {
    getCurrentProject(): Promise<{
      success: boolean;
      project: { id: string; active_scene_id: string; tempo: number; scenes: { id: string }[] };
    }>;
    saveTempo(bpm: number): Promise<Answer>;
    createScene(name?: string): Promise<Answer>;
    duplicateScene(sceneId: string): Promise<Answer & { dbScene?: { id: string; displayName: string } }>;
    deleteScene(sceneId: string): Promise<Answer>;
    switchActiveScene(sceneId: string): Promise<boolean>;
    saveSceneContractPrompt(sceneId: string, prompt: string | null): Promise<Answer>;
    saveSceneGenre(sceneId: string, genre: string | null): Promise<Answer>;
    saveSceneChordProgression(params: {
      sceneId?: string; chordProgression?: { key?: { tonic?: string; mode?: string }; chords?: unknown[] };
    }): Promise<Answer>;
    saveSceneExtractionAudit(sceneId: string, audit: Record<string, unknown>): Promise<Answer>;
    freezeScene(sceneId: string, unfreeze?: boolean): Promise<Answer>;
  };
  loopProject: { updateSceneDisplayName(sceneId: string, displayName: string | null): Promise<Answer> };
  scene: {
    setBars(sceneId: string, bars: number): Promise<Answer>;
    setTimeSignature(sceneId: string, timeSignature: string): Promise<Answer>;
  };
  trackControl: { setMute(trackId: string, muted: boolean): Promise<Answer>; setSolo(trackId: string, solo: boolean): Promise<Answer> };
  undo: { undo(): Promise<{ ok: boolean }> };
}

describe('Web shim change events (#683 3f)', () => {
  let api: ShimApi;
  let projectId: string;
  let firstScene: string;
  let documents: DomainEvent[];
  let tools: ToolExecuted[];
  let trackStates: unknown[][];
  const scopes = (): string[][] => documents.map(event => event.payload.scope);
  const createTrack = async (name: string): Promise<string> =>
    ((await api.pluginHost.invoke(SYNTH, 'createTrack', [{ name, role: 'lead' }])) as { id: string }).id;
  const listen = (): void => {
    documents = [];
    tools = [];
    trackStates = [];
  };

  beforeEach(async () => {
    api = loadBrowserShim<ShimApi>();
    const { project } = await api.projectBinding.getCurrentProject();
    projectId = project.id;
    firstScene = project.active_scene_id;
    listen();
    api.events.onDomainEvent(DOCUMENT_CHANGED, event => { documents.push(event); });
    api.mutations.onToolExecuted(data => { tools.push(data); });
    api.pluginHost.subscribe(SYNTH, 'trackStateChange', (...args) => { trackStates.push(args); });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('a tempo change sends core:document-changed with the project, a rising seq and the scope', async () => {
    expect(await api.projectBinding.saveTempo(128)).toMatchObject({ success: true });
    expect(await api.projectBinding.saveTempo(96)).toMatchObject({ success: true });
    expect(documents.map(event => event.type)).toEqual([DOCUMENT_CHANGED, DOCUMENT_CHANGED]);
    expect(scopes()).toEqual([['tempo'], ['tempo']]);
    expect(documents[0].payload.projectId).toBe(projectId);
    expect(documents[1].payload.seq).toBe(documents[0].payload.seq + 1);
    expect(documents[1].payload.fromSeq).toBe(documents[0].payload.seq);
    expect(tools).toEqual([]);
  });

  it('an edit that stores what is already there sends nothing', async () => {
    expect(await api.projectBinding.saveTempo(128)).toMatchObject({ success: true });
    expect(await api.projectBinding.saveTempo(128)).toMatchObject({ success: true });
    const scene = (await api.projectBinding.getCurrentProject()).project.active_scene_id;
    expect(await api.projectBinding.saveSceneContractPrompt(scene, 'warm lofi')).toMatchObject({ success: true });
    expect(await api.projectBinding.saveSceneContractPrompt(scene, 'warm lofi')).toMatchObject({ success: true });
    expect(scopes()).toEqual([['tempo'], ['scenes']]);
  });

  it('a refused edit sends nothing', async () => {
    expect(await api.projectBinding.saveTempo(Number.NaN)).toMatchObject({ success: false });
    expect(await api.projectBinding.saveTempo(100000)).toMatchObject({ success: false });
    expect(await api.projectBinding.switchActiveScene('no-such-scene')).toBe(false);
    expect(await api.trackControl.setMute('no-such-track', true)).toMatchObject({ success: false });
    expect(documents).toEqual([]);
    expect(tools).toEqual([]);
    expect(trackStates).toEqual([]);
  });

  it('a scene made, described, resized and deleted each send core:document-changed for scenes', async () => {
    const made = await api.projectBinding.createScene('Verse');
    expect(made.success).toBe(true);
    expect(await api.projectBinding.saveSceneContractPrompt(made.id as string, 'warm lofi')).toMatchObject({ success: true });
    expect(await api.scene.setBars(made.id as string, 8)).toMatchObject({ success: true });
    expect(await api.projectBinding.deleteScene(made.id as string)).toMatchObject({ success: true });
    expect(scopes()).toEqual([['scenes'], ['scenes'], ['scenes'], ['scenes']]);
  });

  it('making another scene active sends core:document-changed; the scene already active sends nothing', async () => {
    const made = await api.projectBinding.createScene('Verse');
    listen();
    const active = (await api.projectBinding.getCurrentProject()).project.active_scene_id;
    const other = active === firstScene ? (made.id as string) : firstScene;
    expect(await api.projectBinding.switchActiveScene(active)).toBe(true);
    expect(documents).toEqual([]);
    expect(await api.projectBinding.switchActiveScene(other)).toBe(true);
    expect(scopes()).toEqual([['activeScene']]);
  });

  it('a track made and a track deleted send core:document-changed and mutations:tool-executed', async () => {
    const id = await createTrack('Lead');
    expect(scopes()).toEqual([['tracks']]);
    expect(tools.map(data => data.action)).toEqual(['pluginHost.createTrack']);
    expect(tools[0].result).toMatchObject({ id });
    await api.pluginHost.invoke(SYNTH, 'deleteTrack', [id]);
    expect(scopes()).toEqual([['tracks'], ['tracks']]);
    expect(tools.map(data => data.action)).toEqual(['pluginHost.createTrack', 'pluginHost.deleteTrack']);
    expect(trackStates).toEqual([]);
  });

  it('Mute and Solo through the plug-in host send trackStateChange with the row state', async () => {
    const id = await createTrack('Lead');
    listen();
    await api.pluginHost.invoke(SYNTH, 'setTrackMute', [id, true]);
    await api.pluginHost.invoke(SYNTH, 'setTrackSolo', [id, true]);
    await api.pluginHost.invoke(SYNTH, 'setTrackMute', [id, false]);
    expect(trackStates.map(([trackId]) => trackId)).toEqual([id, id, id]);
    expect(trackStates.map(([, state]) => state)).toEqual([
      { id, muted: true, solo: false, volume: expect.any(Number), pan: expect.any(Number) },
      { id, muted: true, solo: true, volume: expect.any(Number), pan: expect.any(Number) },
      { id, muted: false, solo: true, volume: expect.any(Number), pan: expect.any(Number) },
    ]);
    expect(scopes()).toEqual([['tracks'], ['tracks'], ['tracks']]);
    // Mute and Solo move one row: no panel has to list its tracks again.
    expect(tools).toEqual([]);
  });

  it('Mute and Solo through trackControl send the same trackStateChange', async () => {
    const id = await createTrack('Lead');
    listen();
    expect(await api.trackControl.setMute(id, true)).not.toMatchObject({ success: false });
    expect(await api.trackControl.setSolo(id, true)).not.toMatchObject({ success: false });
    expect(trackStates.map(([trackId, state]) => [trackId, (state as { muted: boolean }).muted, (state as { solo: boolean }).solo]))
      .toEqual([[id, true, false], [id, true, true]]);
    expect(scopes()).toEqual([['tracks'], ['tracks']]);
  });

  it('trackStateChange goes only to the panels of the plug-in that owns the track', async () => {
    const other: unknown[][] = [];
    api.pluginHost.subscribe('@signalsandsorcery/drum-generator', 'trackStateChange', (...args) => { other.push(args); });
    api.pluginHost.subscribe(SYNTH, 'sceneChange', (...args) => { other.push(args); });
    const id = await createTrack('Lead');
    await api.pluginHost.invoke(SYNTH, 'setTrackMute', [id, true]);
    expect(trackStates).toHaveLength(1);
    expect(other).toEqual([]);
  });

  // #683 row 82. Every page call that edits a scene by its id, in the order of the page API.
  const sceneEdits: [string, (sceneId: string) => Promise<Answer>][] = [
    ['projectBinding.saveSceneGenre', id => api.projectBinding.saveSceneGenre(id, 'house')],
    ['projectBinding.saveSceneContractPrompt', id => api.projectBinding.saveSceneContractPrompt(id, 'warm lofi')],
    ['projectBinding.saveSceneChordProgression', id => api.projectBinding.saveSceneChordProgression({
      sceneId: id, chordProgression: { key: { tonic: 'A', mode: 'minor' }, chords: ['A:min', 'F:maj'] },
    })],
    ['projectBinding.saveSceneExtractionAudit', id => api.projectBinding.saveSceneExtractionAudit(id, { tempo: 140 })],
    ['scene.setBars', id => api.scene.setBars(id, 8)],
    ['scene.setTimeSignature', id => api.scene.setTimeSignature(id, '3/4')],
    ['loopProject.updateSceneDisplayName', id => api.loopProject.updateSceneDisplayName(id, 'Chorus')],
  ];

  it.each(sceneEdits)('%s on a scene that is not active leaves the active scene alone', async (_name, call) => {
    const made = await api.projectBinding.createScene('Verse');
    expect((await api.projectBinding.getCurrentProject()).project.active_scene_id).toBe(firstScene);
    listen();
    expect(await call(made.id as string)).toMatchObject({ success: true });
    expect((await api.projectBinding.getCurrentProject()).project.active_scene_id).toBe(firstScene);
    // The scene changed; which scene is active did not, and nothing says it did.
    expect(scopes()).toEqual([['scenes']]);
  });

  it.each([
    ...sceneEdits,
    ['projectBinding.freezeScene', (id: string) => api.projectBinding.freezeScene(id)],
    ['projectBinding.deleteScene', (id: string) => api.projectBinding.deleteScene(id)],
    ['projectBinding.duplicateScene', (id: string) => api.projectBinding.duplicateScene(id)],
  ] as [string, (sceneId: string) => Promise<Answer>][])(
    '%s refuses a scene the project does not have: scene_not_found, nothing made, nothing sent', async (_name, call) => {
      await api.projectBinding.createScene('Verse');
      const before = (await api.projectBinding.getCurrentProject()).project;
      listen();
      expect(await call('no-such-scene')).toMatchObject({ success: false, error: 'scene_not_found' });
      const after = (await api.projectBinding.getCurrentProject()).project;
      expect(after.scenes.map(scene => scene.id)).toEqual(before.scenes.map(scene => scene.id));
      expect(after.active_scene_id).toBe(before.active_scene_id);
      expect(documents).toEqual([]);
      expect(tools).toEqual([]);
    });

  it('duplicateScene adds the copy and leaves the active scene alone: one call, one effect', async () => {
    const copied = await api.projectBinding.duplicateScene(firstScene);
    expect(copied).toMatchObject({ success: true, dbScene: { id: expect.any(String) } });
    const copy = copied.dbScene?.id as string;
    expect(copy).not.toBe(firstScene);
    const { project } = await api.projectBinding.getCurrentProject();
    expect(project.active_scene_id).toBe(firstScene);
    // The scene list changed; the active scene did not, so nothing says it did.
    expect(scopes()).toEqual([['scenes']]);

    // A copy of a scene that is not the active one leaves the active scene alone too.
    listen();
    const second = await api.projectBinding.duplicateScene(copy);
    expect(second).toMatchObject({ success: true });
    expect((await api.projectBinding.getCurrentProject()).project.active_scene_id).toBe(firstScene);
    expect(scopes()).toEqual([['scenes']]);
  });

  it('the Duplicate control: the copy call, then the call that makes the copy active', async () => {
    const copied = await api.projectBinding.duplicateScene(firstScene);
    const copy = copied.dbScene?.id as string;
    expect(await api.projectBinding.switchActiveScene(copy)).toBe(true);
    expect((await api.projectBinding.getCurrentProject()).project.active_scene_id).toBe(copy);
    expect(scopes()).toEqual([['scenes'], ['activeScene']]);
  });

  it('an undo that moved sends core:document-changed and mutations:tool-executed', async () => {
    // A new project starts at the tempo the audio engine was left at, and the engine outlives a shim load in
    // Jest: saving that same tempo again would be no edit and leave nothing to undo.
    const { tempo } = (await api.projectBinding.getCurrentProject()).project;
    expect(await api.projectBinding.saveTempo(tempo === 128 ? 96 : 128)).toMatchObject({ success: true });
    listen();
    expect(await api.undo.undo()).toMatchObject({ ok: true });
    expect(scopes()).toEqual([['history']]);
    expect(tools.map(data => data.action)).toEqual(['undo.undo']);
    listen();
    // Nothing left to undo: refused, and silent.
    expect(await api.undo.undo()).toMatchObject({ ok: false });
    expect(documents).toEqual([]);
    expect(tools).toEqual([]);
  });

  it('a subscriber that left hears nothing more, and one that throws does not stop the others or the edit', async () => {
    const heard: string[] = [];
    const leave = api.events.onDomainEvent(event => { heard.push(event.type); });
    api.events.onDomainEvent('scene:created', () => { heard.push('wrong type'); });
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    api.events.onDomainEvent(() => { throw new Error('listener failed'); });
    const after: string[] = [];
    api.events.onDomainEvent(event => { after.push(event.type); });
    expect(await api.projectBinding.saveTempo(128)).toMatchObject({ success: true });
    expect(heard).toEqual([DOCUMENT_CHANGED]);
    expect(after).toEqual([DOCUMENT_CHANGED]);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('subscriber threw'), expect.any(Error));
    leave();
    expect(await api.projectBinding.saveTempo(96)).toMatchObject({ success: true });
    expect(heard).toEqual([DOCUMENT_CHANGED]);
    expect(after).toEqual([DOCUMENT_CHANGED, DOCUMENT_CHANGED]);
  });
});
