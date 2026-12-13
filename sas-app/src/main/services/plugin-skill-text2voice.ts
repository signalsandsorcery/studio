/**
 * J-t2v (S-871; Steve, D-499: "Signals & Sorcery must be able to operate 100% headless for 100% of functionality"):
 * the host half of the Text2Voice skill `render_vocal_line`, "set this text to music", for `sas`, the HTTP API and the
 * chat (tool `plugin:@signalsandsorcery/text2voice-generator:render_vocal_line`).
 *
 * The orchestration is the plugin's own export `singTextFromParams(host, params)` (sas-text2voice-plugin
 * `src/sing-text.ts`): it builds the panel's generation services from the PluginHost alone and runs the SAME strategy
 * as the panel's Sing button (one model call composes the melody and splits the words; every voice renders through
 * `host.renderVocalLine` and lands on its own audio track through `host.writeAudioClip`). This handler only reaches it
 * and maps its result and its refusals (`SingTextError`, a stable `code`) onto an OperationResult.
 *
 * How it reaches the plugin's code: like the Synth V song writer (plugin-skill-song-writer.ts), the package is loaded
 * LAZILY and the export FEATURE-DETECTED, because a Text2Voice build before J-t2v has no `singTextFromParams`: the
 * module is read as `unknown`, the export checked with a type guard, and an absent export answers a remediation. The
 * error is recognised by shape (`name === 'SingTextError'` and a known `code`), never by `instanceof` across the lazy
 * import. The loader is injectable for tests (no virtual mock of a module that exists on disk).
 *
 * The result type is COPIED from the plugin (`SingTextResult` / `SungLane`, 8185cbc): reconcile when it changes.
 */
import type { OperationResult } from '../../shared/types/tool-registry.types';
import type { NextStep, RemediationCategory } from '../../shared/types/tool-result';
import type { PluginHost } from '../../shared/types/plugin-sdk.types';
import { mkRemediation } from './next-steps-engine';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';

export const TEXT2VOICE_PLUGIN_ID = '@signalsandsorcery/text2voice-generator';
export const TEXT2VOICE_SKILL_ID = 'render_vocal_line';
export const TEXT2VOICE_TOOL = `plugin:${TEXT2VOICE_PLUGIN_ID}:${TEXT2VOICE_SKILL_ID}`;

// ─── copied from sas-text2voice-plugin src/sing-text.ts (8185cbc) — reconcile when it changes ──────────────────

export interface SungLane {
  trackId: string;
  dbId: string;
  voiceIndex: number;
  label: string;
}

export interface SingTextResult {
  sceneId: string;
  readingTrackId: string;
  readingDbId: string;
  created: boolean;
  phrase: string;
  lanes: SungLane[];
  mutedTrackIds: string[];
  notices: string[];
}

export const SING_TEXT_ERROR_CODES = ['bad_input', 'host_too_old', 'no_active_scene', 'scene_not_active', 'track_not_found', 'render_failed'] as const;
export type SingTextErrorCode = (typeof SING_TEXT_ERROR_CODES)[number];

// ─── the feature-detecting loader ────────────────────────────────────────────────────────────────────────────

export type Text2VoiceModuleLoader = () => Promise<unknown>;
export type SingTextFromParamsFn = (host: PluginHost, params: Record<string, unknown>) => Promise<unknown>;

const defaultLoader: Text2VoiceModuleLoader = () => import('@signalsandsorcery/text2voice-generator');
let loadModule: Text2VoiceModuleLoader = defaultLoader;

/** Tests: replace how the plugin module is loaded (null restores the real import). */
export function setText2VoiceModuleLoaderForTests(loader: Text2VoiceModuleLoader | null): void {
  loadModule = loader ?? defaultLoader;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function isCallable(v: unknown): v is (...args: unknown[]) => unknown {
  return typeof v === 'function';
}

/** The plugin's `singTextFromParams`, or null when this build of the plugin has none (or does not load). */
export async function loadSingTextFromParams(): Promise<SingTextFromParamsFn | null> {
  let mod: unknown;
  try {
    mod = await loadModule();
  } catch (err: unknown) {
    console.warn(`[plugin-skill] ${TEXT2VOICE_PLUGIN_ID} did not load: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  const candidates: unknown[] = isRecord(mod) ? [mod.singTextFromParams, isRecord(mod.default) ? mod.default.singTextFromParams : undefined] : [];
  const fn = candidates.find(isCallable);
  if (!fn) return null;
  return async (host: PluginHost, params: Record<string, unknown>): Promise<unknown> => fn(host, params);
}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x: unknown) => typeof x === 'string');

function isLane(v: unknown): v is SungLane {
  return isRecord(v) && typeof v.trackId === 'string' && typeof v.dbId === 'string' && typeof v.voiceIndex === 'number' && typeof v.label === 'string';
}

/** The plugin's result, checked (a plugin that answers another shape is reported, never trusted). */
export function isSingTextResult(v: unknown): v is SingTextResult {
  return (
    isRecord(v) &&
    typeof v.sceneId === 'string' &&
    typeof v.readingTrackId === 'string' &&
    typeof v.readingDbId === 'string' &&
    typeof v.created === 'boolean' &&
    typeof v.phrase === 'string' &&
    Array.isArray(v.lanes) &&
    v.lanes.every(isLane) &&
    isStringArray(v.mutedTrackIds) &&
    isStringArray(v.notices)
  );
}

/** A SingTextError from the plugin, read by shape (the class lives in the lazily loaded package). */
export function singTextErrorCode(err: unknown): SingTextErrorCode | null {
  if (!(err instanceof Error) || err.name !== 'SingTextError') return null;
  const code: unknown = (err as Error & { code?: unknown }).code;
  return typeof code === 'string' && (SING_TEXT_ERROR_CODES as readonly string[]).includes(code) ? (code as SingTextErrorCode) : null;
}

const INSPECT: { cli: string; mcp: { tool: string; args: Record<string, unknown> } } = { cli: 'sas run sas_inspect_scene', mcp: { tool: 'sas_inspect_scene', args: {} } };

/** Each refusal: its remediation category, what to do, and the call that does it. */
function refusalOf(code: SingTextErrorCode, params: Record<string, unknown>): { category: RemediationCategory; fix: string; cli?: string; mcp?: { tool: string; args: Record<string, unknown> } } {
  switch (code) {
    case 'bad_input':
      return { category: 'validation_failed', fix: 'Pass text="<the words to sing>" (and optionally style, voices, voice, trackId).' };
    case 'host_too_old':
      return { category: 'plugin_not_enabled', fix: `This app build cannot render vocal lines; update ${APP_DISPLAY_NAME}.` };
    case 'no_active_scene':
      return { category: 'no_active_scene', fix: 'Activate a scene first, then sing again.', cli: 'sas run scene_get_all', mcp: { tool: 'scene_get_all', args: {} } };
    case 'scene_not_active': {
      const sceneId = typeof params.sceneId === 'string' ? params.sceneId : '<sceneId>';
      return { category: 'unsupported_value', fix: 'Activate that scene first, or omit sceneId to sing in the active scene.', cli: `sas run scene_activate -p sceneId=${sceneId}`, mcp: { tool: 'scene_activate', args: { sceneId } } };
    }
    case 'track_not_found':
      return { category: 'track_not_found', fix: 'Omit trackId to add a new reading, or pass a Text2Voice track of the active scene.', ...INSPECT };
    case 'render_failed':
      return { category: 'unknown', fix: 'Check the model is signed in and the voice exists (listSystemVoices), then try again.' };
  }
}

/** The handler (registered in plugin-skill-handlers.ts under `@signalsandsorcery/text2voice-generator:render_vocal_line`). */
export async function renderVocalLineSkill(params: Record<string, unknown>, host: PluginHost): Promise<OperationResult> {
  const action = TEXT2VOICE_TOOL;
  const sing = await loadSingTextFromParams();
  if (!sing) {
    return {
      success: false,
      action,
      message: 'This Text2Voice build cannot sing headlessly yet.',
      error: 'text2voice_skill_unavailable',
      remediation: mkRemediation('plugin_not_enabled', {
        reason: 'The installed Text2Voice plugin does not export singTextFromParams (it arrives with render_vocal_line, S-871).',
        fix: 'Update the Text2Voice plugin, or sing from its panel (Add Reading, then Sing).',
      }),
    };
  }
  let raw: unknown;
  try {
    raw = await sing(host, params);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const code = singTextErrorCode(err);
    const r = refusalOf(code ?? 'render_failed', params);
    return {
      success: false,
      action,
      message,
      error: code ?? 'render_failed',
      remediation: mkRemediation(r.category, { reason: message, fix: r.fix, ...(r.cli ? { cli: r.cli } : {}), ...(r.mcp ? { mcp: r.mcp } : {}) }),
    };
  }
  if (!isSingTextResult(raw)) {
    return { success: false, action, message: 'Text2Voice answered in an unknown shape.', error: 'text2voice_shape', remediation: mkRemediation('unknown') };
  }
  const n = raw.lanes.length;
  const muted = raw.mutedTrackIds;
  const nextSteps: NextStep[] = muted.map((trackId: string, i: number) => ({
    description: `Unmute ${raw.lanes.find((l) => l.trackId === trackId)?.label ?? `lane ${i + 1}`} to hear it`,
    cli: `sas run dsl_track_mute -p trackId=${trackId} -p mute=false`,
    mcp: { tool: 'dsl_track_mute', args: { trackId, mute: false } },
    priority: i === 0 ? 'primary' : 'secondary',
  }));
  nextSteps.push({ description: 'Inspect the scene', ...INSPECT, priority: 'secondary' });
  return {
    success: true,
    action,
    message:
      `${raw.created ? 'Added a reading and sang' : 'Sang again'} "${raw.phrase}" on ${n} voice${n === 1 ? '' : 's'}.` +
      (muted.length > 0 ? ` ${muted.length} lane${muted.length === 1 ? ' is' : 's are'} muted (new lanes start muted, as in the panel): unmute to hear ${muted.length === 1 ? 'it' : 'them'}.` : ''),
    changes: { ...raw },
    nextSteps,
  };
}
