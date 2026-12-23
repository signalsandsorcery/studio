/** `panel_settings_get` / `panel_settings_set` (panel-group-tools.ts): the panels' own records, through the owning panel. */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { mkRemediation } from '../../services/next-steps-engine';
import { currentCoreWrite } from '../../services/core-write-context';
import { coreTrackOwner } from '../../services/core-host-methods';
import { findCoreTrack } from '../../services/core-document';
import { ENSEMBLE_STYLES, PANEL_FAMILIES, type PanelFamily, type PanelSetting } from '../panel-group-tools';
import { findTrackBySelector } from '../lib/prerequisites';
import { coreDocOr, coreOwnedTrack, hostErrorText, invokeOwnerHost } from './core-panel-route';

type Params = Record<string, unknown>;
type Handler = (params: Params) => Promise<OperationResult>;
interface Row { owner: string; family: PanelFamily; sceneId: string; anchorId: string; name: string; prompt: string; stored: Record<string, unknown> | null }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const refuse = (action: string, reason: string, fix: string): OperationResult =>
  ({ success: false, action, message: reason, error: reason, remediation: mkRemediation('validation_failed', { reason, fix }) });
const says = (what: PanelSetting): string => (what === 'switch' ? 'true or false' : 'min' in what ? `a whole number from ${what.min} to ${what.max}` : what.join(', '));
function fits(what: PanelSetting, value: unknown): boolean {
  if (what === 'switch') return typeof value === 'boolean';
  if ('min' in what) return Number.isInteger(value) && (value as number) >= what.min && (value as number) <= what.max;
  return typeof value === 'string' && what.includes(value);
}

/** The row a track is in: the group's first track holds the words and the settings. */
async function rowOf(action: string, params: Params): Promise<{ ok: true; row: Row } | { ok: false; fail: OperationResult }> {
  const d = coreDocOr(action);
  if (!d.ok) return d;
  const found = await findTrackBySelector(String(params.track ?? '').trim(), action);
  if (!found.ok) return { ok: false, fail: found.errorResult };
  const owned = coreOwnedTrack(action, found.trackId);
  if (!owned.ok) return owned;
  const family = PANEL_FAMILIES[owned.owner];
  const place = findCoreTrack(d.doc.project, found.trackId);
  if (!family || !place) return { ok: false, fail: refuse(action, `"${owned.track.name}" is not a part that a panel generates from words.`, 'Name a drum, synth, bass, arp, pad, ensemble or instrument track.') };
  const sceneId = place.scene.id;
  try {
    const read = (id: string, key: string) => invokeOwnerHost<unknown>(owned.owner, 'getSceneData', [sceneId, `track:${id}:${key}`]);
    let anchorId = found.trackId;
    const voice = family.voiceKey ? await read(anchorId, family.voiceKey) : null;
    if (isRecord(voice) && voice.voiceIndex !== 0) {
      for (const other of place.scene.tracks) {
        if (coreTrackOwner(other) !== owned.owner) continue;
        const its = await read(other.id, family.voiceKey!);
        if (isRecord(its) && its.groupId === voice.groupId && its.voiceIndex === 0) { anchorId = other.id; break; }
      }
    }
    const [prompt, stored] = [await read(anchorId, 'prompt'), family.configKey ? await read(anchorId, family.configKey) : null];
    return { ok: true, row: { owner: owned.owner, family, sceneId, anchorId, name: owned.track.name, prompt: typeof prompt === 'string' ? prompt : '', stored: isRecord(stored) ? stored : null } };
  } catch (err: unknown) {
    return { ok: false, fail: refuse(action, `The settings of "${owned.track.name}" could not be read: ${hostErrorText(err)}`, 'Retry; if it persists, reopen the project.') };
  }
}

/** The settings as the panel shows them: what is stored, and what it starts with where nothing fitting is. */
function shown({ family, stored }: Row): Record<string, unknown> {
  const out = Object.fromEntries(Object.entries(family.settings).map(([name, what]) => [name, fits(what, stored?.[name]) ? stored![name] : family.first[name]]));
  const styles = ENSEMBLE_STYLES[String(out.instrumentation)];
  if (styles && !styles.includes(String(out.style))) out.style = styles[0];
  return out;
}

const get: Handler = async (params) => {
  const action = 'panel_settings_get';
  const found = await rowOf(action, params);
  if (!found.ok) return found.fail;
  const { row } = found;
  const choices = Object.fromEntries(Object.entries(row.family.settings).map(([name, what]) => [name, says(what)]));
  return { success: true, action, message: `The settings of "${row.name}"`, changes: { track: row.name, trackId: row.anchorId, prompt: row.prompt, settings: shown(row), choices, stored: row.stored !== null } };
};

const set: Handler = async (params) => {
  const action = 'panel_settings_set';
  const found = await rowOf(action, params);
  if (!found.ok) return found.fail;
  const { row } = found;
  const { settings } = row.family;
  const names = new Set(Object.values(PANEL_FAMILIES).flatMap((family) => Object.keys(family.settings)));
  const change: Record<string, unknown> = {};
  for (const name of names) {
    const value = params[name];
    if (value === undefined) continue;
    const what = settings[name];
    if (!what) return refuse(action, `"${row.name}" has no ${name}.`, Object.keys(settings).length ? `It has: ${Object.keys(settings).join(', ')}, and prompt.` : 'It has only a prompt.');
    if (!fits(what, value)) return refuse(action, `${name} must be ${says(what)}.`, 'Choose one of these.');
    change[name] = value;
  }
  const { prompt } = params;
  if (prompt !== undefined && typeof prompt !== 'string') return refuse(action, 'prompt must be text.', 'Give the words as text.');
  const changed = Object.keys(change).length > 0;
  if (!changed && prompt === undefined) return refuse(action, 'Nothing to change was given.', 'Give prompt or one of the settings (panel_settings_get lists them).');
  const next = shown({ ...row, stored: { ...shown(row), ...change } });
  if (change.style !== undefined && next.style !== change.style) {
    return refuse(action, `${String(next.instrumentation)} have no style "${String(change.style)}".`, `Choose one of ${ENSEMBLE_STYLES[String(next.instrumentation)]!.join(', ')}.`);
  }
  const write = currentCoreWrite();
  if (write) write.stepName = changed ? 'Change settings' : 'Change words';
  const keep = (key: string, value: unknown) => invokeOwnerHost<void>(row.owner, 'setSceneData', [row.sceneId, `track:${row.anchorId}:${key}`, value]);
  let half = '';
  try {
    if (changed) await keep(row.family.configKey!, { ...row.stored, ...next });
    if (changed) half = 'The settings are changed, the words are not. ';
    if (prompt !== undefined) await keep('prompt', prompt);
  } catch (err: unknown) {
    return refuse(action, `${half || `"${row.name}" was not changed. `}${hostErrorText(err)}`, 'Retry; if it persists, reopen the project.');
  }
  return { success: true, action, message: `Changed "${row.name}"; the notes change when it is generated again`, changes: { track: row.name, trackId: row.anchorId, prompt: prompt ?? row.prompt, settings: next } };
};

export const CORE_PANEL_GROUP_TOOL_HANDLERS: Readonly<Record<string, Handler>> = { panel_settings_get: get, panel_settings_set: set };
