/**
 * Opens a song file saved by Studio on the Web (.sasplay) as a NEW project. The file is only read; the project that was
 * open is closed as by any New, and never written.
 *
 * Everything the file can refuse is refused before a project is made. After that nothing is taken back: a part the
 * engine refuses is named to the musician and the rest stays, and a project without a single scene is a failure that
 * says where the empty project is. Nothing is ever deleted.
 *
 * The whole import is one Undo step. (The mapping itself, without any of this, is web-song-import.ts.)
 */
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import type { CoreIntent } from './core-intents';
import { parseOwnSound } from '../../shared/audio/own-sounds';
import type { CoreOpenHooks, CoreOpenResult } from './core-project-session';
import { planWebSongImport, type WebSong, type WebSongPlan } from './web-song-import';

/** The Web's own limit for a song file; a larger one is not read into memory. */
const MAX_FILE_BYTES = 32 * 1024 * 1024;

/** Panels whose tracks play a synth. The others play a sound from the musician's own library, so none is chosen here. */
const SYNTH_PANELS = new Set(['synth', 'bass', 'pad', 'arp', 'ensemble'].map((name) => `@signalsandsorcery/${name}-generator`));

type Done = { ok: true; exactPresetApplied?: boolean } | { ok: false; error: string };

export interface WebSongOpenDeps {
  parse(bytes: Uint8Array): { ok: true; project: WebSong } | { ok: false; error: string };
  /** A new, open project without a scene. */
  create(name: string, hooks?: CoreOpenHooks): Promise<CoreOpenResult>;
  /** The open project's own id, as its arrangement names it. */
  projectUuid(): string | null;
  stillOpen(projectId: string): boolean;
  /** Every write `fn` makes is one Undo step of that project. */
  asOneStep<R>(projectId: string, fn: () => Promise<R>): Promise<R>;
  submit(intent: CoreIntent): Promise<Done>;
  writePrompt(sceneId: string, prompt: string): Promise<Done>;
  setPanelData(pluginId: string, sceneId: string, key: string, value: unknown): Promise<Done>;
  /** A call of the panel that owns the track or the bus, as the panel itself makes it. */
  asPanel(pluginId: string, sceneId: string, method: string, args: unknown[]): Promise<Done>;
  loadDefaultSound(pluginId: string, sceneId: string, trackId: string, webSound?: string | null): Promise<Done>;
  activate(sceneId: string): Promise<Done>;
}

export type WebSongOpenResult =
  | { success: true; projectId: string; projectName: string; projectPath: string; warnings: string[]; dropped?: CoreOpenResult['dropped'] }
  | { success: false; errorCode: string; error: string };

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const attempt = async (work: () => Promise<Done>): Promise<Done> => {
  try {
    return await work();
  } catch (err: unknown) {
    return { ok: false, error: messageOf(err) };
  }
};

const MOVED = 'Another project was opened before the song was complete. What had come across is kept in its own project.';
class ProjectMoved extends Error {}

export async function openWebSong(filePath: string, hooks?: CoreOpenHooks, deps?: WebSongOpenDeps): Promise<WebSongOpenResult> {
  const d = deps ?? (await defaultDeps());
  const refused = (error: string): WebSongOpenResult => ({ success: false, errorCode: 'WEB_SONG_FILE', error });

  let bytes: Uint8Array;
  try {
    const { size } = await fs.promises.stat(filePath);
    if (size > MAX_FILE_BYTES) return refused('This song file is larger than any that Studio on the Web saves, so it was not read.');
    bytes = new Uint8Array(await fs.promises.readFile(filePath));
  } catch (err: unknown) {
    return refused(`The song file could not be read: ${messageOf(err)}`);
  }
  const song = d.parse(bytes);
  if (!song.ok) return refused(song.error);
  const planned = planWebSongImport(song.project);
  if (!planned.ok) return refused(planned.error);
  const { plan } = planned;

  const made = await d.create(plan.name, hooks);
  if (!made.success || !made.projectId || !made.projectPath) {
    return { success: false, errorCode: made.errorCode ?? 'ENGINE_ERROR', error: made.error ?? 'The new project could not be made.' };
  }
  const projectId = made.projectId;
  let result: { scenes: number; warnings: string[] };
  try {
    result = await d.asOneStep(projectId, () => bringAcross(plan, projectId, d));
  } catch (err: unknown) {
    if (err instanceof ProjectMoved) return { success: false, errorCode: 'PROJECT_CHANGED_WHILE_WAITING', error: MOVED };
    throw err;
  }
  if (result.scenes === 0) {
    return { success: false, errorCode: 'WEB_SONG_NOT_IMPORTED', error: `${result.warnings.join(' ')} The new project is empty and was kept: ${made.projectPath}` };
  }
  return { success: true, projectId, projectName: made.projectName ?? plan.name, projectPath: made.projectPath, warnings: result.warnings, ...(made.dropped ? { dropped: made.dropped } : {}) };
}

async function bringAcross(plan: WebSongPlan, projectId: string, d: WebSongOpenDeps): Promise<{ scenes: number; warnings: string[] }> {
  const warnings: string[] = [];
  const step = async (work: () => Promise<Done>): Promise<Done> => {
    if (!d.stillOpen(projectId)) throw new ProjectMoved();
    return attempt(work);
  };
  /** Runs a write whose loss is one line for the musician. */
  const orSay = async (what: string, work: () => Promise<Done>): Promise<void> => {
    const r = await step(work);
    if (!r.ok) warnings.push(`${what} did not come across: ${r.error}`);
  };

  for (const intent of plan.setup) await orSay(intent.command === 'project.setTempo' ? 'The tempo' : 'The meter', () => d.submit(intent));
  const lost = new Set<string>();
  const idOf = (intent: CoreIntent): string => (intent.params.scene as { id: string }).id;
  const there = new Set<string>();
  // The scene that was open in the song comes first and is chosen before the next one: a page that finds scenes and none
  // chosen takes the first, and its choice would arrive after the song's own.
  const open = plan.scenes.filter((intent) => idOf(intent) === plan.activeSceneId);
  for (const intent of [...open, ...plan.scenes.filter((other) => !open.includes(other))]) {
    const scene = intent.params.scene as { id: string; name: string };
    const index = plan.scenes.slice(0, plan.scenes.indexOf(intent)).filter((before) => there.has(idOf(before))).length;
    const r = await step(() => d.submit({ ...intent, params: { ...intent.params, index } }));
    if (r.ok) {
      there.add(scene.id);
      if (scene.id === plan.activeSceneId) {
        const chosen = await step(() => d.activate(scene.id));
        if (!chosen.ok) warnings.push(`The scene that was open in the song was not chosen: ${chosen.error}`);
      }
    } else {
      lost.add(scene.id);
      warnings.push(`The scene "${scene.name}" did not come across: ${r.error}`);
    }
  }
  if (there.size === 0) return { scenes: 0, warnings };

  for (const { sceneId, prompt } of plan.prompts) {
    if (!lost.has(sceneId)) await orSay('A scene\'s description', () => d.writePrompt(sceneId, prompt));
  }
  let panelWhy: string | null = null;
  for (const { pluginId, sceneId, key, value } of plan.panelData) {
    if (lost.has(sceneId)) continue;
    const r = await step(() => d.setPanelData(pluginId, sceneId, key, value));
    if (!r.ok) panelWhy = r.error;
  }
  if (panelWhy !== null) warnings.push(`Some row orders, voices or fades did not come across: ${panelWhy}`);

  for (const { pluginId, sceneId, method, args, what } of plan.panelCalls) {
    if (!lost.has(sceneId)) await orSay(what, () => d.asPanel(pluginId, sceneId, method, args));
  }

  if (plan.arrangement) {
    const doc = { ...plan.arrangement, projectId: d.projectUuid() ?? '' };
    // It names the scenes and tracks it plays, so with one of them missing it would play a different song.
    if (lost.size > 0) warnings.push('The arrangement did not come across, because a scene it needs is missing.');
    else await orSay('The arrangement', () => d.submit({ command: 'arrangement.insert', params: { arrangementId: doc.id, doc } }));
  }

  const names = new Map(plan.scenes.flatMap((s) => (s.params.scene as { tracks: Array<{ id: string; name: string }> }).tracks.map((t) => [t.id, t.name] as const)));
  const played: string[] = [];
  const silent: string[] = [];
  const own: string[] = [];
  let why: string | null = null;
  for (const { trackId, sceneId, pluginId, webSound } of plan.instruments) {
    if (lost.has(sceneId)) continue;
    const r: Done | null = SYNTH_PANELS.has(pluginId) ? await step(() => d.loadDefaultSound(pluginId, sceneId, trackId, webSound)) : null;
    if (parseOwnSound(webSound)) {
      own.push(names.get(trackId) ?? 'Track');
      continue;
    }
    if (r && !r.ok) why = r.error;
    if (r?.ok && r.exactPresetApplied) continue;
    (r?.ok ? played : silent).push(names.get(trackId) ?? 'Track');
  }
  const list = (all: string[]): string => [...new Set(all)].join(', ');
  if (played.length > 0) warnings.push(`The Web's built-in sounds are not in the desktop app. These tracks play its default instrument: ${list(played)}.`);
  if (silent.length > 0) warnings.push(`These tracks are silent until you choose a sound for them: ${list(silent)}.${why ? ` ${why}` : ''}`);
  if (own.length > 0) warnings.push(`These tracks played your own samples, and a song file holds no audio. Import the samples in this app too, then choose the sound for each: ${list(own)}.`);
  for (const { kind, message, names: about } of plan.left) if (kind !== 'sound') warnings.push(`${message} (${list(about)})`);
  return { scenes: there.size, warnings };
}

/** The open core project's own calls: the ones a panel, a tool and the New button use. */
async function defaultDeps(): Promise<WebSongOpenDeps> {
  const [{ parseSasplayZip }, session, { getCurrentCoreProject }, write, { planGroupFor }, { writeCoreSceneContract }, { dispatchCoreHostMethod }, { DEFAULT_SYNTH }, { coreDeckSetActiveScene }, { peekCoreDocumentStore }] = await Promise.all([
    import('../../shared/sasplay/reader'),
    import('./core-project-session'),
    import('./core-project-state'),
    import('./core-write-context'),
    import('./core-intents'),
    import('./core-scene-contract-service'),
    import('./core-host-methods'),
    import('./core-plugin-hosting'),
    import('./core-deck-play'),
    import('./core-document-runtime'),
  ]);
  const reread = async (): Promise<void> => {
    const store = peekCoreDocumentStore();
    if (store?.getDocument()) await store.resync();
  };
  /** A call of the panel that owns the track, as the panel itself makes it. */
  const asPanel = async (pluginId: string, sceneId: string, method: string, args: unknown[]): Promise<Done> => {
    const projectRef = getCurrentCoreProject()?.id;
    if (!projectRef) return { ok: false, error: 'No project is open.' };
    const routed = dispatchCoreHostMethod({ pluginId, activeSceneId: sceneId, projectRef }, method, args);
    if (!routed) return { ok: false, error: `${method} does not write to this project.` }; // it would have been left out without a word
    await routed;
    return { ok: true };
  };
  return {
    parse: parseSasplayZip,
    create: (name, hooks) => session.newCoreProject({ name, empty: true }, hooks),
    projectUuid: () => getCurrentCoreProject()?.uuid ?? null,
    stillOpen: (projectId) => getCurrentCoreProject()?.id === projectId,
    asOneStep: (projectRef, fn) => {
      const group = planGroupFor(`web-song-${randomUUID()}`);
      return write.runInCoreWrite({ actor: write.currentCoreWrite()?.actor ?? 'app', ...(group ? { group } : {}), projectRef, seqs: [] }, fn);
    },
    submit: async (intent) => {
      const r = await write.submitCoreIntents([intent]);
      if (!r.ok) return { ok: false, error: r.error };
      // The next write looks its scene up in the held document.
      if (!r.data.caughtUp) await reread();
      return { ok: true };
    },
    writePrompt: async (sceneId, prompt) => {
      const r = await writeCoreSceneContract(sceneId, prompt);
      return r.success ? { ok: true } : { ok: false, error: r.error ?? 'It could not be written.' };
    },
    setPanelData: (pluginId, sceneId, key, value) => asPanel(pluginId, sceneId, 'setSceneData', [sceneId, key, value]),
    asPanel,
    loadDefaultSound: async (pluginId, sceneId, trackId, webSound) => {
      const loaded = await asPanel(pluginId, sceneId, 'loadSynthPlugin', [trackId, DEFAULT_SYNTH]);
      if (!loaded.ok) return loaded;
      if (typeof webSound === 'string' && (webSound.startsWith('simulacrum:') || webSound.startsWith('sim_'))) {
        try {
          const { simulacrumPresetService } = await import('../../music-engine/services/simulacrum-preset-service');
          const preset = await simulacrumPresetService.loadPresetById(webSound);
          if (preset) {
            const applied = await asPanel(pluginId, sceneId, 'setRawPluginState', [trackId, 0, preset.stateBase64]);
            if (applied.ok) {
              await asPanel(pluginId, sceneId, 'setSceneData', [sceneId, `track:${trackId}:presetId`, preset.id]);
              await asPanel(pluginId, sceneId, 'setSceneData', [sceneId, `track:${trackId}:presetName`, preset.badgeName]);
              await asPanel(pluginId, sceneId, 'setSceneData', [sceneId, `track:${trackId}:presetCategory`, preset.category]);
              return { ok: true, exactPresetApplied: true };
            }
          }
        } catch {
          // Fall back to default Simulacrum init patch with warning
        }
      }
      return loaded;
    },
    activate: async (contentId) => {
      const r = await coreDeckSetActiveScene({ deckId: 'loop-a', contentId });
      if (!r.success) return { ok: false, error: r.error ?? 'It could not be chosen.' };
      // `scene.activate` has no seq: without this the page would read the old active scene.
      await reread();
      return { ok: true };
    },
  };
}
