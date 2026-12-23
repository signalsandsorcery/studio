/**
 * What a panel or the assistant asks about the song on Web: its scenes, transport and order, the panel's own
 * project-wide data, and the calls Web has nothing behind yet.
 *
 * The answers are Desktop's (main/services/core-host-methods.ts, core-deck-host.ts, plugin-host-mixins). The outline and
 * the rule for which panel data Undo takes back are Desktop's own code. What a browser cannot do is refused by name, in
 * the shape the call promises: thrown where it promises a value, returned where its result carries an error.
 */

import { summarizeArrangement } from '../../main/services/arranger/arrangement-editing';
import { outlineFromSummary } from '../../main/services/arranger/outline-from-summary';
import { undoClassForPanelKey } from '../../main/services/core-data-undo-ledger';
import {
  PluginError, type AnimateState, type ArrangementOutline, type ComposeSceneResult, type PluginAppToolResult,
  type PluginSceneInfo, type PluginTransportState,
} from '../../shared/types/plugin-sdk.types';
import { DEFAULT_TIME_SIGNATURE, formatMeter, tryParseTimeSignature } from '../../shared/utils/time-signature';
import type { BrowserAppTools } from './browserAppTools';
import { catalogOf } from './browserArrangement';
import type { BrowserPluginStateStore } from './browserPluginState';
import type { BrowserProjectState } from './browserProjectPersistence';
import type { BrowserSongLyrics } from './browserSongLyrics';
import { UNSUPPORTED_ON_WEB, unsupportedOnWebMessage } from './unsupportedOnWeb';

/** One saved value of a panel's project-wide data. `undefined`: nothing was stored. */
export interface ProjectDataStep { pluginId: string; key: string; before: unknown; after: unknown }

export interface SongCallsHost {
  project(): BrowserProjectState;
  store: BrowserPluginStateStore;
  tools: Pick<BrowserAppTools, 'list' | 'has' | 'run'>;
  lyrics: Pick<BrowserSongLyrics, 'read' | 'setSection' | 'setDescription'>;
  transport(): { playing: boolean; bpm: number; positionBeats: number };
  write<T>(apply: () => T): Promise<T>;
  record(step: ProjectDataStep): void;
}

const METHODS = new Set([
  'getSceneList', 'getSceneName', 'getSceneKey', 'getTransportState', 'getArrangementOutline',
  'getProjectData', 'setProjectData', 'getSongLyrics', 'setSectionLyrics', 'setSongDescription',
  'composeScene', 'getAnimateState', 'setAnimation', 'removeAnimation', 'refreshAnimations',
  'listAppTools', 'executeAppTool',
]);

function unavailable(feature: string): never {
  throw new PluginError('NOT_IMPLEMENTED', unsupportedOnWebMessage(feature), { reason: UNSUPPORTED_ON_WEB, retryable: false });
}

function keyArg(method: string, key: unknown): string {
  if (typeof key !== 'string' || key.length === 0) {
    throw new PluginError('VALIDATION_ERROR', `${method}: key must be a non-empty string`);
  }
  return key;
}

export class BrowserSongCalls {
  constructor(private readonly host: SongCallsHost) {}

  handles(method: string): boolean { return METHODS.has(method); }

  async invoke(pluginId: string, method: string, args: readonly unknown[]): Promise<unknown> {
    switch (method) {
      case 'getSceneList': return this.scenes().map((s): PluginSceneInfo => ({ id: s.id, name: s.id, isMuted: false }));
      case 'getSceneName': return this.scenes().find(s => s.id === args[0])?.name ?? null;
      case 'getSceneKey': return this.sceneKey(args[0]);
      case 'getTransportState': return this.transport();
      case 'getArrangementOutline': return this.outline();
      case 'getProjectData': return this.host.store.getProjectData(pluginId, keyArg(method, args[0])) ?? null;
      case 'setProjectData': return this.setProjectData(pluginId, keyArg(method, args[0]), args[1]);
      case 'getSongLyrics': return this.host.lyrics.read();
      case 'setSectionLyrics': return this.host.lyrics.setSection(pluginId, args[0], args[1]);
      case 'setSongDescription': return this.host.lyrics.setDescription(pluginId, args[0]);
      case 'composeScene': return this.composeScene(args[0]);
      case 'getAnimateState': return { animations: [] } satisfies AnimateState;
      case 'setAnimation':
      case 'removeAnimation': return unavailable('Animations');
      // Nothing is animated, so there is nothing to push again.
      case 'refreshAnimations': return undefined;
      case 'listAppTools': return this.host.tools.list(args[0] as { scope?: string } | undefined);
      default: return this.executeAppTool(args[0], args[1]);
    }
  }

  private scenes(): ReturnType<typeof catalogOf>['scenes'] { return catalogOf(this.host.project()).scenes; }

  private sceneKey(sceneId: unknown): { key: string; mode: string } | null {
    const { scenes } = this.host.project();
    const key = typeof sceneId === 'string' && Object.hasOwn(scenes, sceneId) ? scenes[sceneId].key : undefined;
    return key?.tonic ? { key: key.tonic, mode: key.mode || 'major' } : null;
  }

  private transport(): PluginTransportState {
    const { playing, bpm, positionBeats } = this.host.transport();
    const { activeSceneId, scenes } = this.host.project();
    const meter = tryParseTimeSignature(activeSceneId ? scenes[activeSceneId]?.timeSignature : undefined);
    return {
      isPlaying: playing, isPaused: !playing && positionBeats > 0, bpm, position: positionBeats * 60 / bpm,
      timeSignature: meter ? formatMeter(meter) : DEFAULT_TIME_SIGNATURE,
    };
  }

  private outline(): ArrangementOutline | null {
    const project = this.host.project();
    if (!project.arrangement) return null;
    return outlineFromSummary(project.arrangement, summarizeArrangement(project.arrangement, catalogOf(project)));
  }

  private async setProjectData(pluginId: string, key: string, value: unknown): Promise<void> {
    // A copy: the panel may go on changing its own object.
    const text = JSON.stringify(value);
    const after: unknown = text === undefined ? undefined : JSON.parse(text);
    await this.host.write(() => {
      const before = this.host.store.getProjectData(pluginId, key);
      if (JSON.stringify(before) === text) return;
      this.host.store.setProjectData(pluginId, key, after);
      if (undoClassForPanelKey(pluginId, key)) this.host.record({ pluginId, key, before, after });
    });
  }

  private composeScene(options: unknown): ComposeSceneResult {
    const prompt = options !== null && typeof options === 'object' ? (options as { contractPrompt?: unknown }).contractPrompt : undefined;
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw new PluginError('VALIDATION_ERROR', 'composeScene: contractPrompt is required', { reason: 'MISSING_PROMPT' });
    }
    return { success: false, tracksCreated: 0, error: unsupportedOnWebMessage('Composing a whole scene') };
  }

  private async executeAppTool(name: unknown, params: unknown): Promise<PluginAppToolResult> {
    const action = String(name);
    if (this.host.tools.has(action)) return this.host.tools.run(action, params);
    return {
      success: false, action, message: unsupportedOnWebMessage(`The tool "${action}"`),
      error: `Tool "${action}" is not registered`,
    };
  }
}
