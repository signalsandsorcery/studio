/**
 * S-536 (app half): plugin editor windows on a project of the engine core.
 *
 * The core serves the C++ engine's editor wire (sas-engine-core `s536-editors` 23e9527, `crates/core/src/editors.rs` +
 * `plugins.rs`), so the app calls it through the SAME engine client methods it uses for a legacy-engine project
 * (`showPluginEditor` / `hidePluginEditor` / `showPanelBusFxEditor`, engine-mixins/plugin.ts and bus.ts); only the
 * addressing differs:
 *   - a track or a bus is its document uuid (on core projects the track's id, its engine id and its row id are one
 *     value), and `pluginIndex` is the slot's index in the document's chain (`plugin.list` lists the chain first, then
 *     the fader and the meter rows, so the two index spaces agree on every slot);
 *   - the slot is chosen from the held document (`core-document-runtime.ts`), never from the legacy engine's list.
 *
 * What the core answers (its C++-parity rules):
 *   - `plugin.showEditor {trackId, pluginIndex, guardEditorReset}`: `{success: true}` once the open is SENT (the core
 *     never waits for the plugin host); `{success: false}` with no error for a row it has no window for (a built-in,
 *     a sampler, an External not hosted by a ready live chain, failed to load, quarantined, with no editor, or a busy
 *     host). A refusal the plugin host makes later arrives as `event.pluginEditorClosed {reason: "unavailable"}` then
 *     `event.pluginEditorUnavailable` (core-editor-notices.ts says so to the user).
 *   - `plugin.hideEditor`: always `{success: true}`.
 *   - `panelBus.showFxEditor {panelBusId, pluginIndex}`: `{success: true}`, or the error `Failed to open FX editor on
 *     bus` for a row with no window to open.
 *   - The editor-reset guard: the app passes the same `guardEditorReset` it passes the C++ engine (true for an
 *     instrument that is not Surge XT, false for an effect); the core honours an explicit value.
 *
 * D-418: nothing here runs for a legacy-engine project; the legacy bodies (plugin-host-mixins/instrument.ts, track-fx.ts,
 * bus.ts, track-external-fx-service.ts, the rack/fx tools) are unchanged.
 */

import type { BridgeResult } from '../../audio-engine/bridge-interface';
import { noteSoundEngineEvent } from '../../audio-engine/sound-activity';
import type { CoreBus, CoreSlot, CoreTrack } from './core-document';

/** The engine client surface the editor windows use (the shared engine client serves the core's wire). */
export interface CoreEditorEngine {
  showPluginEditor(trackId: string, pluginIndex: number, guardEditorReset?: boolean): Promise<BridgeResult<{ success: boolean }>>;
  hidePluginEditor(trackId: string, pluginIndex: number): Promise<BridgeResult<{ success: boolean }>>;
  showPanelBusFxEditor(panelBusId: string, pluginIndex: number): Promise<BridgeResult<void>>;
}

/** The scan's plugin identities (the same sets the legacy FX filter reads), or null when the scan is unavailable. */
export interface CoreEditorScanSets {
  /** Scan ids (`VST3-<name>-<hash>-<uid>`, the identifier form of a converted slot) of every instrument. */
  instruments: ReadonlySet<string>;
  /** Scan ids of every effect. */
  fx: ReadonlySet<string>;
  /**
   * The scan's entry for a bare VST3 class id (32 hex digits, the identifier form of a slot the core loaded by app id):
   * its kind, or null when the scan lists no plugin of that class. Absent: the class-id form is not consulted.
   */
  kindOfClassId?(classId: string): Promise<'instrument' | 'fx' | null>;
}

let engineOverride: (() => Promise<CoreEditorEngine>) | null = null;
let scanOverride: (() => Promise<CoreEditorScanSets | null>) | null = null;

/** Test seam: the engine the editor calls go to (null: the shared engine). */
export function _setCoreEditorEngineForTests(get: (() => Promise<CoreEditorEngine>) | null): void {
  engineOverride = get;
}

/** Test seam: the scan sets (null: the plugin scan cache). */
export function _setCoreEditorScanForTests(get: (() => Promise<CoreEditorScanSets | null>) | null): void {
  scanOverride = get;
}

async function editorEngine(): Promise<CoreEditorEngine> {
  if (engineOverride) return engineOverride();
  const { getSharedEngine } = await import('../../audio-engine/engine-client');
  return getSharedEngine();
}

async function scanSets(): Promise<CoreEditorScanSets | null> {
  if (scanOverride) return scanOverride();
  try {
    const { pluginScanCache } = await import('./plugin-scan-cache');
    return {
      instruments: await pluginScanCache.getInstrumentPluginIdSet(),
      fx: await pluginScanCache.getFxPluginIdSet(),
      kindOfClassId: async (classId) => {
        const hit = await pluginScanCache.getByClassId(classId);
        return hit ? (hit.instrument ? 'instrument' : 'fx') : null;
      },
    };
  } catch {
    return null; // the app's record decides alone
  }
}

/** A slot's display name (`TAL-BassLine-101`, `Surge XT`, `Reverb`, `Sampler`): resolver-source.ts `defaultSlotName`. */
export async function coreEditorSlotName(slot: CoreSlot): Promise<string> {
  const identifier = identifierOf(slot);
  if (slot.type === 'external' && identifier === 'sas.simulacrum') {
    return 'Simulacrum';
  }
  const { defaultSlotName } = await import('../tools/lib/resolver-source');
  // #558: a slot loaded by app id carries the bare class id as its identifier; the scan names it (so the words, and
  // instrumentEditorGuard's Surge rule, see "Surge XT" rather than 32 hex digits).
  if (slot.type === 'external' && identifier !== '') {
    const { scanNameOfClassId } = await import('./core-plugin-hosting');
    const scanned = await scanNameOfClassId(identifier);
    if (scanned) return scanned;
  }
  return defaultSlotName(slot);
}

/**
 * The C++ app's guard rule (plugin-host-mixins/instrument.ts, rack-operations.ts): third-party instruments reset
 * their patch when the native editor attaches, so the engine arms a snapshot/restore guard; Surge XT opts out.
 */
export function instrumentEditorGuard(name: string): boolean {
  return !name.includes('Surge');
}

function identifierOf(slot: CoreSlot): string {
  const v = slot.fields.identifier;
  return typeof v === 'string' ? v : '';
}

/**
 * The track's instrument CANDIDATE, as the legacy host picks it: the first plugin of the chain (the engine's list has the
 * fader and meter rows after the chain; the document's chain has none). Null for an empty chain.
 */
export function coreInstrumentSlot(track: CoreTrack): { slot: CoreSlot; index: number } | null {
  const slot = track.chain[0];
  return slot ? { slot, index: 0 } : null;
}

/** What a slot is, from what the app knows of it (never from its position in the chain). */
export type CoreSlotKind = 'instrument' | 'fx' | 'unknown';

/**
 * Is the External `slot` of `track` an instrument or an effect? Decided from what describes the slot, never from
 * its index (the 2026-12-05 smoke: an effect alone on a MIDI track's chain, loaded by app id so its identifier is
 * the bare class id, was taken for the instrument because it sat at index 0):
 *   1. the plugin scan's own description of it (`isSynth`), matched in both identifier forms: the scan id of a
 *      converted slot (`VST3-<name>-<hash>-<uid>`) and the bare class id of a slot the core loaded by app id (the
 *      core arms its editor guard by the same description's `isInstrument`);
 *   2. the app's record of the slot in the core document (`meta['app.plugins']`, written when the app loaded it:
 *      `kind` instrument or fx);
 *   3. otherwise unknown: not opened as an effect, since its window would open without the editor-reset guard an
 *      instrument needs ({@link unknownSlotKindWords} says why).
 */
export async function coreSlotKind(track: CoreTrack, slot: CoreSlot): Promise<CoreSlotKind> {
  const id = identifierOf(slot);
  if (id === 'sas.simulacrum') return 'instrument';
  if (id !== '') {
    const scan = await scanSets();
    if (scan) {
      if (scan.instruments.has(id)) return 'instrument';
      if (scan.fx.has(id)) return 'fx';
      if (/^[0-9a-f]{32}$/i.test(id) && scan.kindOfClassId) {
        const kind = await scan.kindOfClassId(id);
        if (kind) return kind;
      }
    }
  }
  const { corePluginRecords } = await import('./core-plugin-hosting');
  return corePluginRecords(track).get(slot.id)?.kind ?? 'unknown';
}

/** Why an editor did not open (or that it did). */
export type CoreEditorOutcome =
  | { ok: true; name: string; index: number }
  | { ok: false; code: 'NO_INSTRUMENT' | 'NOT_INSTRUMENT' | 'UNKNOWN_KIND' | 'NO_FX' | 'ENGINE' | 'NO_WINDOW'; error: string; name?: string };

/** The words for a `{success: false}` (the core has no window to open for the slot now). */
export function noWindowWords(name: string): string {
  return `the new engine has no window to open for "${name}" right now (it is still loading, failed to load, or has no editor)`;
}

function engineError(r: { error?: string }): string {
  return r.error ?? 'unknown engine error';
}

/**
 * mgmt legacy check S2: the sound gate opened `editor:<track>:<index>` when `plugin.showEditor` was sent; a
 * `{success: false}` answer is an `ok` reply and the core sends no event for it, so the core path ends the source
 * itself (as `pluginEditorUnavailable` does). The shared `noteSoundCallAnswered` is untouched (D-418).
 */
function windowNeverOpened(trackId: string, pluginIndex: number): void {
  noteSoundEngineEvent('pluginEditorUnavailable', { trackId, pluginIndex });
}

/** The refusal of a first slot that is not an instrument (an effect, or a built-in): no instrument window to open. */
export function notAnInstrumentWords(trackId: string, name: string): string {
  return `The first plugin on track ${trackId} is "${name}", an effect, not an instrument: there is no instrument editor to open (open its window with fx_open_editor)`;
}

/** The refusal of a first slot that neither the plugin scan nor the app's record describes. */
export function unknownInstrumentWords(trackId: string, name: string): string {
  return `Can't tell whether the first plugin on track ${trackId} ("${name}") is an instrument or an effect: the plugin scan does not list it and the project has no record of it (try again once the plugin scan has finished)`;
}

/**
 * Open the instrument's window of a core track (`plugin.showEditor`, the C++ app's guard rule). The candidate is the
 * chain's first slot (where the legacy host and the core put the instrument), but it opens only when that slot IS an
 * instrument: a sampler, or an External whose kind ({@link coreSlotKind}) is an instrument. An effect there (a track
 * whose only plugin is an effect) or a slot nothing describes is refused: its window would otherwise open with the
 * instrument's editor-reset guard armed.
 */
export async function openCoreInstrumentEditor(track: CoreTrack): Promise<CoreEditorOutcome> {
  const found = coreInstrumentSlot(track);
  if (!found) return { ok: false, code: 'NO_INSTRUMENT', error: 'No instrument plugin found on track' };
  if (found.slot.type === 'external' && identifierOf(found.slot) === 'sas.simulacrum') {
    return {
      ok: false,
      code: 'NO_WINDOW',
      name: 'Simulacrum',
      error: 'Simulacrum is built into Studio and has no separate plugin window; use Shuffle or the track sound controls to change its sound',
    };
  }
  const name = await coreEditorSlotName(found.slot);
  const kind = found.slot.type === 'sampler' ? 'instrument' : found.slot.type === 'external' ? await coreSlotKind(track, found.slot) : 'fx';
  if (kind === 'unknown') return { ok: false, code: 'UNKNOWN_KIND', error: unknownInstrumentWords(track.id, name), name };
  if (kind !== 'instrument') return { ok: false, code: 'NOT_INSTRUMENT', error: notAnInstrumentWords(track.id, name), name };
  const r = await (await editorEngine()).showPluginEditor(track.id, found.index, instrumentEditorGuard(name));
  if (!r.ok) return { ok: false, code: 'ENGINE', error: engineError(r), name };
  if (r.data?.success !== true) {
    windowNeverOpened(track.id, found.index);
    return { ok: false, code: 'NO_WINDOW', error: noWindowWords(name), name };
  }
  return { ok: true, name, index: found.index };
}

/**
 * Close the instrument's window of a core track (`plugin.hideEditor`, which the core always answers `{success:
 * true}`): false when the track has no plugin or the call failed (logged; the legacy close is a no-op either way).
 */
export async function closeCoreInstrumentEditor(track: CoreTrack): Promise<boolean> {
  const found = coreInstrumentSlot(track);
  if (!found) return false;
  const r = await (await editorEngine()).hidePluginEditor(track.id, found.index);
  if (!r.ok) {
    console.warn(`[CoreEditors] plugin.hideEditor failed for track ${track.id}: ${engineError(r)}`);
    return false;
  }
  return true;
}

/** The legacy refusal of an index that is not an external effect (track-external-fx-service.ts `withExternalFxAt`). */
export function notAnExternalFxWords(trackId: string, fxIndex: number): string {
  return `No external FX at chain index ${fxIndex} on track ${trackId} — the instrument and built-in FX are not addressable here`;
}

/** The refusal of an External that neither the plugin scan nor the app's record describes (instrument or effect?). */
export function unknownSlotKindWords(trackId: string, fxIndex: number): string {
  return `Can't tell whether the plugin at chain index ${fxIndex} on track ${trackId} is an effect or the instrument: the plugin scan does not list it and the project has no record of it (try again once the plugin scan has finished)`;
}

/** Open the window of the external effect at chain index `fxIndex` of a core track (`plugin.showEditor`, no guard). */
export async function openCoreTrackFxEditor(track: CoreTrack, fxIndex: number): Promise<CoreEditorOutcome> {
  const slot = Number.isInteger(fxIndex) && fxIndex >= 0 ? track.chain[fxIndex] : undefined;
  if (!slot || slot.type !== 'external') return { ok: false, code: 'NO_FX', error: notAnExternalFxWords(track.id, fxIndex) };
  const kind = await coreSlotKind(track, slot);
  if (kind === 'unknown') return { ok: false, code: 'NO_FX', error: unknownSlotKindWords(track.id, fxIndex) };
  if (kind !== 'fx') return { ok: false, code: 'NO_FX', error: notAnExternalFxWords(track.id, fxIndex) };
  const name = await coreEditorSlotName(slot);
  // The legacy service sends the mixin's default (guardEditorReset false) for an effect: the same here.
  const r = await (await editorEngine()).showPluginEditor(track.id, fxIndex);
  if (!r.ok) return { ok: false, code: 'ENGINE', error: `Failed to open FX editor at ${fxIndex}: ${engineError(r)}`, name };
  if (r.data?.success !== true) {
    windowNeverOpened(track.id, fxIndex);
    return { ok: false, code: 'NO_WINDOW', error: `Failed to open FX editor at ${fxIndex}: ${noWindowWords(name)}`, name };
  }
  return { ok: true, name, index: fxIndex };
}

/** Open the window of the effect at chain index `fxIndex` of a core bus (`panelBus.showFxEditor {panelBusId}`). */
export async function openCoreBusFxEditor(bus: CoreBus, fxIndex: number): Promise<CoreEditorOutcome> {
  const slot = Number.isInteger(fxIndex) && fxIndex >= 0 ? bus.chain[fxIndex] : undefined;
  if (!slot || slot.type !== 'external') {
    return { ok: false, code: 'NO_FX', error: `No external FX at chain index ${fxIndex} on the bus` };
  }
  const name = await coreEditorSlotName(slot);
  const r = await (await editorEngine()).showPanelBusFxEditor(bus.id, fxIndex);
  if (!r.ok) return { ok: false, code: 'ENGINE', error: engineError(r), name };
  return { ok: true, name, index: fxIndex };
}
