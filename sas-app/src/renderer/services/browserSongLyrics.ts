/**
 * The song's words on Web: one lyric document for the arrangement, a section for each placement of a scene.
 *
 * The rules, the view and the tools' answers are Desktop's own (main/services/arranger/song-lyrics-*.ts). The document is
 * kept with the page's data for the project, and as on Desktop it is not an Undo step. It is not in the song's file: Save As
 * says so.
 */
import { applySongDescription } from '@signalsandsorcery/plugin-sdk/song-lyrics';
import { resolveInstance } from '../../main/services/entity-resolver';
import { summarizeArrangement } from '../../main/services/arranger/arrangement-editing';
import { parseSongLyrics, SONG_LYRICS_KEY, SONG_LYRICS_PLUGIN_ID } from '../../main/services/arranger/song-lyrics-parse';
import {
  isLyricsFailure, lyricsOwnershipFailure, patchOfParams, planSection, type LyricsFailure, type PlannedLyrics,
} from '../../main/services/arranger/song-lyrics-plan';
import { placementsOf, reconcileSongLyrics } from '../../main/services/arranger/song-lyrics-store';
import { songLyricsView, type SongLyricsTarget } from '../../main/services/arranger/song-lyrics-view';
import { PluginError, type PluginAppTool, type PluginAppToolResult } from '../../shared/types/plugin-sdk.types';
import type { SongLyrics, SongLyricsChange, SongLyricsSectionPatch } from '../../shared/types/song-lyrics.types';
import { catalogOf } from './browserArrangement';
import type { BrowserPluginStateStore } from './browserPluginState';
import type { BrowserProjectState } from './browserProjectPersistence';

export interface SongLyricsHost {
  project(): BrowserProjectState;
  store: Pick<BrowserPluginStateStore, 'getProjectData' | 'setProjectData' | 'listAllTracks'>;
  write<T>(apply: () => T): Promise<T>;
  /** Tell the Lyrics tab and the panels. */
  changed(projectId: string, arrangementId: string, doc: SongLyrics, change: SongLyricsChange): void;
}

type Params = Readonly<Record<string, unknown>>;
type Result = PluginAppToolResult & { changes?: Record<string, unknown> };
type Written = PlannedLyrics & { target: SongLyricsTarget };

const NO_ARRANGEMENT: LyricsFailure = { ok: false, reason: 'no-arrangement', detail: 'This project has no arrangement yet. Start one first.' };
const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []): PluginAppTool =>
  ({ name, description, scope: 'project', inputSchema: { type: 'object', properties, required } });

const TOOLS: readonly PluginAppTool[] = [
  tool('lyrics_get', 'The words of the song: its description and, in song order, each section with its lines, role and repeat.', {}),
  tool('lyrics_set_section', 'Write one section of the song. Only the fields you pass change; null clears role and sameAs. A role also links later sections of the same scene and role that have no words of their own, unless vary is true.', {
    instanceId: { type: 'string', description: 'The section, from lyrics_get' },
    index: { type: 'integer', description: 'Or its 0-based position in the song' },
    instance: { type: 'string', description: 'Or its name, such as "Chorus (2)" or "the second verse"' },
    lines: { type: ['array', 'string'], items: { type: 'string' }, description: 'One line for each sung phrase' },
    locks: { type: 'array', items: { type: 'integer' }, description: '0-based lines that a rewrite keeps' },
    hints: { type: 'array', description: 'The section\'s notes, all of them: [{ role: "user" | "model", text, at }]' },
    role: { type: ['null', 'string'], description: 'verse, chorus, bridge or your own word' },
    sameAs: { type: ['null', 'string'], description: 'The section of the same scene whose words it repeats; null for its own words' },
    vary: { type: 'boolean', description: 'true: link no repeats' },
  }),
  tool('lyrics_set_description', 'Say what the whole song is about, in a sentence or two. An empty text clears it.',
    { description: { type: 'string', description: 'At most 2000 characters' } }, ['description']),
];

export class BrowserSongLyrics {
  constructor(private readonly host: SongLyricsHost) {}

  list(options?: { scope?: string }): PluginAppTool[] {
    return options?.scope && options.scope !== 'project' ? [] : TOOLS.map(one => ({ ...one }));
  }

  has(name: string): boolean { return TOOLS.some(one => one.name === name); }

  /** The document of the open song, or null when nothing was written. */
  read(): SongLyrics | null { return this.stored(this.host.project()); }

  hasWords(): boolean {
    const doc = this.read();
    return !!doc && (doc.description !== '' || [...Object.values(doc.sections), ...doc.spare].some(s => s.lines.some(line => line.trim() !== '')));
  }

  private stored(project: BrowserProjectState): SongLyrics | null {
    const value = this.host.store.getProjectData(SONG_LYRICS_PLUGIN_ID, SONG_LYRICS_KEY);
    if (!project.arrangement || value === undefined) return null;
    const doc = parseSongLyrics(JSON.stringify(value));
    // A copied project has a new arrangement id; the words are the same.
    return doc && { ...doc, arrangementId: String(project.arrangement.id) };
  }

  private target(project: BrowserProjectState): SongLyricsTarget | null {
    const { arrangement, projectId } = project;
    if (!arrangement) return null;
    const catalog = catalogOf(project);
    return {
      projectId, arrangementId: String(arrangement.id), arrangement, catalog,
      summary: summarizeArrangement(arrangement, catalog), placements: placementsOf(arrangement),
    };
  }

  private save(project: BrowserProjectState, doc: SongLyrics, change: SongLyricsChange): void {
    this.host.store.setProjectData(SONG_LYRICS_PLUGIN_ID, SONG_LYRICS_KEY, doc);
    this.host.changed(project.projectId, doc.arrangementId, doc, change);
  }

  /** The arrangement changed: the words of a section taken out are set aside, and come back with it. */
  follow(): void {
    const project = this.host.project();
    const doc = this.stored(project);
    const next = doc && project.arrangement && reconcileSongLyrics(doc, placementsOf(project.arrangement), Date.now());
    if (next) this.save(project, next.doc, { instanceIds: next.instanceIds });
  }

  private write(plan: (before: SongLyrics | null, target: SongLyricsTarget) => PlannedLyrics | LyricsFailure, byPluginId?: string): Promise<Written | LyricsFailure> {
    return this.host.write(() => {
      const project = this.host.project();
      const target = this.target(project);
      if (!target) return NO_ARRANGEMENT;
      const planned = plan(this.stored(project), target);
      if (isLyricsFailure(planned)) return planned;
      if (planned.changed) {
        const { doc, instanceIds, description } = planned;
        this.save(project, doc, { ...(instanceIds.length ? { instanceIds } : {}), ...(description ? { description } : {}), ...(byPluginId ? { byPluginId } : {}) });
      }
      return { ...planned, target };
    });
  }

  private writeSection(instanceId: string, patch: unknown, chorusRule: boolean, pluginId?: string): Promise<Written | LyricsFailure> {
    return this.write((before, target) => {
      if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
        return { ok: false, reason: 'invalid-patch', detail: 'The patch must be an object' };
      }
      const change = patch as SongLyricsSectionPatch;
      const denied = pluginId && lyricsOwnershipFailure(pluginId, before, instanceId, change,
        id => this.host.store.listAllTracks().find(t => t.id === id)?.pluginId);
      return denied || planSection(before, target, instanceId, change, chorusRule, Date.now());
    }, pluginId);
  }

  private writeDescription(description: unknown, pluginId?: string): Promise<Written | LyricsFailure> {
    return this.write((before, { arrangementId }) => {
      if (typeof description !== 'string') return { ok: false, reason: 'invalid-patch', detail: 'The description must be a string' };
      const r = applySongDescription(before, { arrangementId, now: Date.now() }, description);
      return r.ok ? { doc: r.doc, changed: r.changed, instanceIds: [], description: true, repeats: [] } : { ok: false, reason: r.reason, detail: r.detail };
    }, pluginId);
  }

  // --- A panel's calls -----------------------------------------------------------------------------------------

  async setSection(pluginId: string, instanceId: unknown, patch: unknown): Promise<void> {
    settle(await this.writeSection(String(instanceId), patch, false, pluginId));
  }

  async setDescription(pluginId: string, description: unknown): Promise<void> {
    settle(await this.writeDescription(description, pluginId));
  }

  // --- The tools, for the Lyrics tab and an agent ----------------------------------------------------------------

  async run(action: string, raw: unknown): Promise<Result> {
    const params: Params = raw !== null && typeof raw === 'object' ? raw as Params : {};
    const refused = (failure: { reason: string; detail: string }): Result =>
      ({ success: false, action, message: failure.detail, error: failure.reason, changes: { reason: failure.reason } });
    const answer = (message: string, changes: Record<string, unknown>): Result => ({ success: true, action, message, changes, data: changes });

    if (action === 'lyrics_get') {
      const project = this.host.project();
      const target = this.target(project);
      if (!target) return refused(NO_ARRANGEMENT);
      const view = songLyricsView(target, this.stored(project), []);
      const written = view.sections.filter(s => s.status !== 'empty').length;
      return answer(`${view.sections.length} section${view.sections.length === 1 ? '' : 's'} in song order, ${written} with words.`, { ...view });
    }

    let written: Written | LyricsFailure;
    let id: string | undefined;
    if (action === 'lyrics_set_description') written = await this.writeDescription(params.description);
    else {
      const section = this.section(params);
      if ('detail' in section) return refused(section);
      id = section.id;
      written = await this.writeSection(id, patchOfParams(params), params.vary !== true);
    }
    if (isLyricsFailure(written)) return refused(written);
    const { target, doc, changed, repeats } = written as Written;
    const { arrangementId } = target;
    if (!changed) return { success: false, action, message: 'Nothing changed: the song already says that.', error: 'no_change', changes: { arrangementId } };
    if (id === undefined) {
      return answer(doc.description ? 'The song has its description.' : 'The description of the song is cleared.', { arrangementId, description: doc.description });
    }
    const instanceIds = written.instanceIds.length ? written.instanceIds : [id];
    const sections = songLyricsView(target, doc, []).sections.filter(s => instanceIds.includes(s.instanceId));
    return answer(`Wrote ${instanceIds.length} section${instanceIds.length === 1 ? '' : 's'}.`, { arrangementId, instanceId: id, instanceIds, repeats, sections });
  }

  private section(params: Params): { id: string } | { reason: string; detail: string } {
    if (typeof params.instanceId === 'string' && params.instanceId) return { id: params.instanceId };
    const target = this.target(this.host.project());
    if (!target) return NO_ARRANGEMENT;
    const at = typeof params.index === 'number' ? target.placements[params.index]?.instanceId : undefined;
    if (at) return { id: at };
    if (typeof params.instance !== 'string' || !params.instance.trim()) {
      return { reason: 'missing_instance', detail: 'Name the section: instanceId, index or instance (such as "Verse (2)").' };
    }
    const sections = target.summary.instances.map(i => ({ id: i.instanceId, label: i.label, sceneName: i.sceneName, index: i.index }));
    const found = resolveInstance({ selector: params.instance }, sections);
    if (found.match && found.status === 'resolved') return { id: found.match.id };
    if (found.status === 'ambiguous') {
      const names = (found.candidates ?? []).map(({ candidate }) => `#${candidate.index} ${candidate.label}`).join(', ');
      return { reason: 'clarification_needed', detail: `"${params.instance}" could be: ${names}. Pass the index.` };
    }
    return { reason: 'unknown-section', detail: `No section "${params.instance}" in this arrangement: ${sections.map(s => s.label).join(', ')}.` };
  }
}

/** A panel hears a refusal as the SDK's error. */
function settle(written: Written | LyricsFailure): void {
  if (!isLyricsFailure(written)) return;
  throw new PluginError(written.reason === 'not-owned' ? 'NOT_OWNED' : 'VALIDATION_ERROR', written.detail, { reason: written.reason });
}
