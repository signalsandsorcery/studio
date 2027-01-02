/**
 * Local arrangement EDITING tools (S-061): agent parity with the desktop
 * arrangement editor. Every edit is a contract op batch applied through the
 * ArrangementWorkspace (one undoable step, labelled like the editor's), so an
 * agent's edit and a drag in the timeline land in the same op log and the
 * same undo history. The playing arrangement follows edits live (the playback
 * service replans and patches the engine).
 *
 * Targets: the project's ONE arrangement (S-105, D-051 — the workspace's
 * `projectArrangementId`; arrangement_start seeds it). Instances are
 * named by `instanceId` or by `index` (0-based timeline position) — both come
 * from arrangement_get. Results carry the contract's `dropped` reasons when an
 * op could not apply.
 *
 * Placed treatments (S-094): arrangement_place_treatment /
 * arrangement_remove_treatment — the treatments the editor can place, for agents.
 *
 * Copy / paste (S-097, D-048): arrangement_copy / arrangement_paste /
 * arrangement_delete_region / arrangement_duplicate — the editor's ⌘C / ⌘V /
 * Delete / ⌘D, through the SAME session clipboard (arrangement-clipboard.ts).
 *
 * Beat resolution (S-373, contract 0.12.0): the region tools, split, paste
 * and arrangement_trim_clip take an optional beat (1-based, the meter's
 * notated beat: eighths in 6/8) next to each bar. A call that names only
 * bars behaves exactly as before.
 *
 * Per-clip fades and gain (S-381, contract 0.13.0): arrangement_set_clip
 * gives ONE clip its own fade-in / fade-out (length and shape) and level —
 * the editor's clip handles and wave edit view (the contract's clipEditOps).
 * arrangement_set_layer's fades and gain stay the variant-wide defaults for
 * clips without their own.
 *
 * Pickup bars (S-385, contract 0.14.0): arrangement_set_pickup sets the song's
 * bars before bar 1 (the editor's "+ Bar" / "−"), filled by the first
 * section's loop; arrangement_get shows them (pickupBars / pickupQn) and counts
 * quarter notes from the song start.
 *
 * Core projects (S-636, D-499): the tools named in lib/core-shared-route.ts run this same code as their core handler.
 * `target()` then opens the core's arrangement (core-arrangement-store.ts: `arrangement.getDoc`, one
 * `arrangement.applyOps` per edit, pinned to the head the plan was made on), so the replies are the same on both
 * kinds; the music DB and the legacy runtime are never touched there. Undo / redo
 * (core-arrangement-handlers.ts) are not shared.
 */

import {
  asInstanceId,
  assetTreatmentType,
  asTrackId,
  asVariantId,
  beatsPerBar,
  clipEdgeOps,
  clipEditOps,
  clipRegion,
  copyRegion,
  copySections,
  deleteRegionOps,
  FADE_CURVES,
  joinOps,
  layerBars,
  MAX_PICKUP_BARS,
  MISSING_SCENE_METER,
  pasteRegionOps,
  pasteSectionOps,
  runRegion,
  splitOps,
  timelineSlots,
  TREATMENT_SPECS,
  type ArrangementClipboard,
  type ArrangementDoc,
  type InstanceId,
  type Op,
  type RegionSelection,
  type RegionSpan,
  type SceneCatalog,
  type TimelineSlot,
  type TreatmentParamSpec,
  type ClipFadeChange,
  type FadeCurve,
  type GainPoint,
} from '@signalsandsorcery/arranger-contract';

import type { OperationResult, ToolDefinition, ToolOutputSchema } from '../../shared/types/tool-registry.types';
import type { NextStep } from '../../shared/types/tool-result';
import { makeDomainEvent, type DomainEvent } from '../../shared/types/domain-events';
import type { EditOutcome, InstanceRef, PlayIntent } from '../services/arranger/arrangement-editing';
import type { WorkspaceResult } from '../services/arranger/arrangement-workspace';
import type { ArrangementEditStore } from '../services/core-arrangement-store';
import { isCoreSharedRoute } from './lib/core-shared-route';
import { legacyArrangementRefusal } from './lib/legacy-arrangement-refusal';
import { arrangementClipboard } from '../services/arranger/arrangement-clipboard';
import { mkRemediation } from '../services/next-steps-engine';
import type { InstanceCandidate } from '../services/entity-resolver';
import {
  findCatalogLayerBySelector,
  findCatalogSceneBySelector,
  findInstanceBySelector,
  requireProjectAsync,
  type CatalogLayerOption,
  type CatalogSceneOption,
} from './lib/prerequisites';

/**
 * S-636: the arrangement a call edits, through its store (the music DB's workspace on a legacy project; the core's
 * arrangement client on a core project, core-arrangement-store.ts). S-591C: the legacy runtime is gone (it could never
 * be built once the music DB was retired), so only the core's store is left; the legacy-only paths (undo / redo, takes)
 * answer legacyOnly.
 */
interface Target {
  ws: ArrangementEditStore;
  projectId: string;
  arrangementId: string;
}

function edited(t: Target, label: string | null): DomainEvent[] {
  return [makeDomainEvent('arrangement:edited', { projectId: t.projectId, arrangementId: t.arrangementId, label })];
}

const GET_STEP: NextStep = {
  description: 'Read the arrangement (instances, variants, layer states)',
  cli: 'sas run arrangement_get',
  mcp: { tool: 'arrangement_get', args: {} },
  priority: 'primary',
};

function noArrangement(action: string): OperationResult {
  const remediation = mkRemediation('unsupported_value', {
    reason: 'This project has no arrangement yet.',
    fix: 'Run arrangement_start: it seeds the project\'s arrangement (every scene once) and builds it.',
    cli: 'sas run arrangement_start',
    mcp: { tool: 'arrangement_start', args: {} },
  });
  return { success: false, action, message: remediation.reason, error: 'no_arrangement', remediation };
}

/** The arrangement a call targets (see the file header). */
async function target(
  action: string,
  projectId: string,
  _params: Record<string, unknown>
): Promise<{ ok: true; t: Target } | { ok: false; result: OperationResult }> {
  // S-636: on a core project (this handler running as its core handler) the core's arrangement, never the DB's.
  if (isCoreSharedRoute(action)) {
    const { openCoreArrangementStore } = await import('../services/core-arrangement-store');
    const open = await openCoreArrangementStore(action);
    if (!open.ok) return { ok: false, result: open.absence === 'none' ? noArrangement(action) : open.result };
    return { ok: true, t: { ws: open.store, projectId: open.projectId, arrangementId: open.arrangementId } };
  }
  // S-591C: the legacy runtime is gone; no legacy project is ever bound (the requireProject gate refuses first).
  void projectId;
  return { ok: false, result: legacyArrangementRefusal(action) };
}

/** A legacy-only path reached without the legacy runtime (never on the routes the ledger allows). */
function legacyOnly(action: string): OperationResult {
  const remediation = mkRemediation('unsupported_value', { reason: `${action} runs on the legacy engine's arrangement only.` });
  return { success: false, action, message: remediation.reason, error: 'unsupported_in_core_project', remediation };
}

/** A non-empty trimmed string, or null. */
function selectorOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

type ArrangementEditing = typeof import('../services/arranger/arrangement-editing');
/** S-192: why arrangement_get lists a row as silent — the arranger's own M / S (S-210, D-090: the only cause). */
type SilentRowReason = 'row-muted' | 'other-row-soloed';

/** The timeline's instances as resolver candidates (label, host scene, position). */
function instanceCandidates(editing: ArrangementEditing, doc: ArrangementDoc, catalog: SceneCatalog): InstanceCandidate[] {
  return editing.summarizeArrangement(doc, catalog).instances.map((i) => ({ id: i.instanceId, label: i.label, sceneName: i.sceneName, index: i.index }));
}

function sceneOptions(catalog: SceneCatalog): CatalogSceneOption[] {
  return catalog.scenes.map((s) => ({ id: String(s.id), name: s.name ?? String(s.id) }));
}

/** The catalog's layers (optionally one scene's), with their scene names. */
function layerOptions(catalog: SceneCatalog, sceneId?: string | null): CatalogLayerOption[] {
  const names = new Map(catalog.scenes.map((s) => [String(s.id), s.name ?? String(s.id)]));
  return catalog.tracks
    .filter((t) => !sceneId || String(t.homeSceneId) === sceneId)
    .map((t) => ({ id: String(t.id), name: t.name ?? String(t.id), role: t.role ?? null, sceneId: String(t.homeSceneId), sceneName: names.get(String(t.homeSceneId)) ?? String(t.homeSceneId) }));
}

/** The host scene of an instance / variant target, or null when it doesn't resolve. */
function hostSceneOf(editing: ArrangementEditing, doc: ArrangementDoc, catalog: SceneCatalog, variantId: string | null, ref: InstanceRef): string | null {
  if (variantId) {
    const v = doc.variants[variantId as keyof typeof doc.variants];
    return v ? String(v.sceneId) : null;
  }
  const inst = editing.resolveInstance(doc, catalog, ref);
  if ('ok' in inst) return null;
  const v = doc.variants[inst.variantId];
  return v ? String(v.sceneId) : null;
}

function instanceRef(params: Record<string, unknown>): InstanceRef {
  return {
    ...(typeof params.instanceId === 'string' && params.instanceId ? { instanceId: params.instanceId } : {}),
    ...(typeof params.index === 'number' ? { index: params.index } : {}),
  };
}

function editFailure(action: string, outcome: Extract<EditOutcome, { ok: false }>): OperationResult {
  const category = outcome.code === 'unknown_track' ? 'track_not_found' : outcome.options ? 'clarification_needed' : 'unsupported_value';
  const remediation = mkRemediation(category, {
    reason: outcome.message,
    ...(outcome.options && outcome.options.length > 0
      ? { fix: `Choose one of: ${outcome.options.map((o) => `${o.id} (${o.name})`).slice(0, 40).join('; ')}` }
      : {}),
    cli: GET_STEP.cli,
    mcp: GET_STEP.mcp,
  });
  return { success: false, action, message: outcome.message, error: outcome.code, remediation };
}

/** The timeline after an edit, compact: "#0 Verse 1 (4 bars)"; S-319: "#2 Verse 2 (4 bars, take 2/3)". */
async function timeline(t: Target): Promise<string[]> {
  const doc = t.ws.load();
  if (!doc) return [];
  const { summarizeArrangement } = await import('../services/arranger/arrangement-editing');
  return summarizeArrangement(doc, t.ws.catalog()).instances.map((i) => {
    const takes = (i.takes ?? []).map((k) => `take ${k.take}/${k.of}${k.picked ? ' picked' : ''}`);
    return `#${i.index} ${i.label} (${i.lengthBars} bars${i.linkedWith.length > 0 ? `, linked ×${i.linkedWith.length + 1}` : ''}${takes.length > 0 ? `, ${takes.join(', ')}` : ''})`;
  });
}

/** Apply a planned edit and describe the outcome. */
async function applyEdit(action: string, t: Target, outcome: EditOutcome, extra: Record<string, unknown> = {}): Promise<OperationResult> {
  if (!outcome.ok) return editFailure(action, outcome);
  return commit(action, t, outcome.ops, outcome.label, {
    ...(outcome.created ? { created: outcome.created } : {}),
    ...(outcome.alsoAffects ? { alsoAffects: outcome.alsoAffects } : {}),
    ...extra,
  });
}

async function commit(action: string, t: Target, ops: Op[], label: string, extra: Record<string, unknown> = {}): Promise<OperationResult> {
  const applied = await t.ws.apply(action, ops, label);
  if (!applied.ok) return applied.refused;
  return describe(action, t, applied.result, label, extra);
}

async function describe(action: string, t: Target, result: WorkspaceResult | null, label: string, extra: Record<string, unknown> = {}): Promise<OperationResult> {
  const dropped = (result?.dropped ?? []).map((d) => ({ op: d.op.op, reason: d.reason, ...(d.detail ? { detail: d.detail } : {}) }));
  const applied = result?.applied.length ?? 0;
  const undo = t.ws.undoState();
  if (applied === 0) {
    const reason = dropped.length > 0 ? dropped.map((d) => `${d.op}: ${d.reason}${d.detail ? ` (${d.detail})` : ''}`).join('; ') : 'nothing changed';
    const remediation = mkRemediation('unsupported_value', { reason: `No change: ${reason}.`, cli: GET_STEP.cli, mcp: GET_STEP.mcp });
    return { success: false, action, message: remediation.reason, error: 'no_change', remediation, changes: { arrangementId: t.arrangementId, dropped } };
  }
  return {
    success: true,
    action,
    message: `${label}.${dropped.length > 0 ? ` ${dropped.length} op(s) dropped.` : ''}${
      Array.isArray(extra.notes) && extra.notes.length > 0 ? ` ${(extra.notes as string[]).join(' ')}` : ''
    }`,
    events: edited(t, label),
    changes: {
      arrangementId: t.arrangementId,
      label,
      applied,
      dropped,
      ...extra,
      timeline: await timeline(t),
      canUndo: undo.canUndo,
      canRedo: undo.canRedo,
    },
    nextSteps: [GET_STEP],
  };
}

const INSTANCE_PROPS = {
  instanceId: { type: 'string', description: 'The instance (from arrangement_get)' },
  index: { type: 'number', description: 'Or its 0-based position on the timeline' },
  instance: { type: 'string', description: 'Or by name: its label ("Chorus (2)"), its scene ("the verse") or a position ("the second chorus", "the last verse")' },
};
const INSTANCE_INPUT = 'instanceId, index, or instance (a label like "Chorus (2)", a scene like "the verse", or "the second chorus")';

function commonOut(extra: Record<string, unknown> = {}): ToolOutputSchema {
  return {
    type: 'object',
    properties: { arrangementId: { type: 'string' }, applied: { type: 'number' }, dropped: { type: 'array' }, timeline: { type: 'array' }, ...extra },
    required: ['arrangementId'],
  };
}

// ---------------------------------------------------------------------------
// Arrangements
// ---------------------------------------------------------------------------

export const arrangement_get: ToolDefinition = {
  name: 'arrangement_get',
  scope: 'project',
  deferLoading: true,
  readOnly: true,
  cli: { command: 'arrangement get', examples: ['sas run arrangement_get'] },
  description: `Read a LOCAL arrangement: its instances in timeline order (index, instanceId, label like "Chorus (2)", or a bare "Verse" when the scene appears once; scene, lengthBars, meter, startBar, linked copies), its variants (what an instance plays: host scene, length, library flag, which instances use it) with every layer's EFFECTIVE play state ('on', 'off', or a bar mask like '00001111' = enters at bar 5; fades in quarter notes; gain dB; clip splits — variant-local bars where a new clip starts (section starts always are); subBar when a layer starts, stops, splits or jumps phase INSIDE a bar (play = bar → one '0'/'1' per beat, "0011" = its last two beats; splits / phaseSegments as { bar, beat } — beats 1-based, the meter's beat: eighths in 6/8); clips — the clip edges with fades / a level of their own (arrangement_set_clip: { bar, beat, fadeInBeats?, fadeOutBeats?, fadeInCurve?, fadeOutCurve?, gainDb? }; the fade-in and level of the clip starting there, the fade-out of the one ending there); home vs guest), and the project's scenes (what can be inserted). Pickup bars (arrangement_set_pickup): pickupBars before song bar 1, pickupQn their length; bars (startBar, totalBars) count from the first section's downbeat, quarter notes (startQn, totalQn — and the loop tools' beats) from the song start, the pickup included.

WHEN TO USE: before any arrangement edit — it gives the instanceIds / indexes / trackIds the editing tools take.
OUTPUTS: { changes: { arrangementId, name, totalBars, totalQn, pickupBars, pickupQn, instances[], variants[], scenes[], rowStates[] (the rows' own mute / solo), silentRows[] (every row you don't hear, with why: reasons ⊂ 'row-muted' | 'other-row-soloed' — the arranger's own M / S, the ONLY thing that silences a row here: mute / solo in Compose don't apply to the arrangement), undo: { canUndo, canRedo, undoLabel, redoLabel } (canRedo / redoLabel are null on new-engine projects: the engine does not report its redo stack yet) } }.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  outputSchema: { type: 'object', properties: { arrangementId: { type: 'string' }, instances: { type: 'array' }, variants: { type: 'array' }, scenes: { type: 'array' } }, required: ['arrangementId', 'instances'] },
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_get';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    const got = await target(action, gate.project.id, params);
    if (!got.ok) return got.result;
    const t = got.t;
    const doc = t.ws.load();
    if (!doc) return noArrangement(action);
    const { summarizeArrangement } = await import('../services/arranger/arrangement-editing');
    const catalog = t.ws.catalog();
    const summary = summarizeArrangement(doc, catalog);
    // S-167: the rows' own mute / solo, and which rows you don't hear (mute wins; solo silences the rest).
    const { silentTracks } = await import('@signalsandsorcery/arranger-contract');
    const nameOf = (id: string): string => catalog.tracks.find((x) => String(x.id) === id)?.name ?? id;
    const rowStates = Object.entries(doc.trackStates ?? {}).map(([id, st]) => ({ trackId: id, name: nameOf(id), muted: st?.muted === true, soloed: st?.soloed === true }));
    // S-210 (D-090): only the arranger's own M / S silence a row here (Compose's mutes are Compose's).
    const arranger = new Set(silentTracks(doc, catalog).map((id) => String(id)));
    const rowMuted = new Set(rowStates.filter((r) => r.muted).map((r) => r.trackId));
    const silentRows = catalog.tracks
      .map((tr) => String(tr.id))
      .filter((id) => arranger.has(id))
      .map((id) => {
        const reasons: SilentRowReason[] = [rowMuted.has(id) ? 'row-muted' : 'other-row-soloed'];
        return { trackId: id, name: nameOf(id), reasons };
      });
    return {
      success: true,
      action,
      message: `"${summary.name}": ${summary.instances.length} instance(s), ${summary.totalBars} bars${pickupText(summary.pickupBars)}.`,
      changes: { ...summary, rowStates, silentRows, undo: t.ws.undoState() },
    };
  },
};

/** S-385: " + 2 pickup bars" (nothing without them). */
function pickupText(bars: number): string {
  return bars > 0 ? ` + ${bars} pickup bar${bars === 1 ? '' : 's'}` : '';
}

// ---------------------------------------------------------------------------
// Pickup bars (S-385, contract 0.14.0)
// ---------------------------------------------------------------------------

export const arrangement_set_pickup: ToolDefinition = {
  name: 'arrangement_set_pickup',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: {
    command: 'arrangement pickup',
    examples: ['sas run arrangement_set_pickup -p bars=2', 'sas run arrangement_set_pickup -p bars=0'],
  },
  description: `Set the song's PICKUP BARS in a LOCAL arrangement — the editor's "+ Bar" / "−" left of bar 1: bars 0, −1 … before the first section, so the song starts inside its loop with no silence (start on bar 7 of an 8-bar verse = bars=2 before it). They play the first section's loop up to its downbeat, in phase: every layer sounding at that downbeat carries back into them (its fade-in moves to the song start); a layer silent at the downbeat stays silent there. They are the song's, not a section's: whichever section is first fills them (a reorder refills them); with no section yet they wait, silent. Song bar 1 stays the first section's downbeat (startBar never moves); quarter-note positions (startQn, totalQn, the loop's beats) count from the song start, so they move by the pickup. One undoable step.
INPUTS: bars (a whole number 0–${MAX_PICKUP_BARS}; 0 removes them).
OUTPUTS: { changes: { label, pickupBars, pickupQn (their length in quarter notes; 0 while there is no section), leadsInto (the first section's label, or null), timeline } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      bars: { type: 'number', description: `How many pickup bars before bar 1: 0–${MAX_PICKUP_BARS} (0 removes them)` },
    },
    required: ['bars'],
  },
  outputSchema: commonOut({
    pickupBars: { type: 'number' },
    pickupQn: { type: 'number' },
    leadsInto: { type: 'string', description: 'The first section\'s label (null with no section)' },
  }),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_set_pickup';
    const bars = params.bars;
    if (typeof bars !== 'number' || !Number.isInteger(bars) || bars < 0 || bars > MAX_PICKUP_BARS) {
      return refuse(action, `bars is how many pickup bars lead in to bar 1: a whole number from 0 to ${MAX_PICKUP_BARS} (0 removes them).`, 'invalid_pickup').refused;
    }
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    const got = await target(action, gate.project.id, params);
    if (!got.ok) return got.result;
    const t = got.t;
    const doc = t.ws.load();
    if (!doc) return noArrangement(action);
    const now = doc.pickupBars ?? 0;
    if (now === bars) {
      return refuse(action, bars > 0 ? `The song already has ${bars} pickup bar${bars === 1 ? '' : 's'}.` : 'The song has no pickup bars.', 'no_change').refused;
    }
    const label = bars > 0 ? `Set the pickup to ${bars} bar${bars === 1 ? '' : 's'}` : 'Remove the pickup bars';
    const written = await t.ws.apply(action, [{ op: 'set_pickup_bars', pickupBars: bars > 0 ? bars : null }], label);
    if (!written.ok) return written.refused;
    const result: WorkspaceResult = written.result;
    const after = result.doc ?? doc;
    const { summarizeArrangement } = await import('../services/arranger/arrangement-editing');
    const summary = summarizeArrangement(after, t.ws.catalog());
    const first = summary.instances[0];
    const notes =
      bars > 0
        ? [first ? `${first.label}'s loop leads in to bar 1 (${summary.pickupQn} quarter notes).` : 'There is no section yet: the first section you add fills them.']
        : [];
    return describe(action, t, result, label, { pickupBars: summary.pickupBars, pickupQn: summary.pickupQn, leadsInto: first ? first.label : null, notes });
  },
};

// ---------------------------------------------------------------------------
// Instances
// ---------------------------------------------------------------------------

async function withDoc(
  action: string,
  projectId: string,
  params: Record<string, unknown>,
  plan: (ctx: {
    t: Target;
    doc: ArrangementDoc;
    catalog: SceneCatalog;
    editing: ArrangementEditing;
    newId: () => string;
  }) => EditOutcome | { refused: OperationResult } | Promise<EditOutcome | { refused: OperationResult }>
): Promise<OperationResult> {
  const got = await target(action, projectId, params);
  if (!got.ok) return got.result;
  const t = got.t;
  const doc = t.ws.load();
  if (!doc) return noArrangement(action);
  const editing = await import('../services/arranger/arrangement-editing');
  const { v4: uuidv4 } = await import('uuid');
  const planned = await plan({ t, doc, catalog: t.ws.catalog(), editing, newId: (): string => uuidv4() });
  // A name selector that didn't resolve: its clarification / not-found envelope.
  if ('refused' in planned) return planned.refused;
  return applyEdit(action, t, planned);
}

export const arrangement_insert_instance: ToolDefinition = {
  name: 'arrangement_insert_instance',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: { command: 'arrangement insert', examples: ['sas run arrangement_insert_instance -p sceneId=<scene> -p index=2', 'sas run arrangement_insert_instance -p sceneId=<scene> -p lengthBars=8', 'sas run arrangement_insert_instance -p scene=Chorus -p label="Final chorus"'] },
  description: `Insert a scene into a LOCAL arrangement at a timeline position. A fresh drop plays every layer of the scene. Alternatively pass variantId to insert a LINKED copy of an existing variant (edits to one change both).
INPUTS: sceneId (from arrangement_get scenes) or scene (its name, e.g. "Chorus") OR variantId; index (0-based, default = the end); lengthBars (optional whole bars, default the scene loop length; longer loops the scene in phase); label (optional, e.g. "Final chorus").
OUTPUTS: { changes: { created: { instanceId, variantId }, timeline, dropped } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: { type: 'string', description: 'The scene to insert' },
      scene: { type: 'string', description: 'Or the scene by name ("Chorus")' },
      variantId: { type: 'string', description: 'Or an existing variant (linked copy)' },
      index: { type: 'number', description: '0-based timeline position (default: the end)' },
      lengthBars: { type: 'number', description: 'Whole bars (default: the scene loop length)' },
      label: { type: 'string', description: 'Instance label' },
    },
    required: [],
  },
  outputSchema: commonOut({ created: { type: 'object' } }),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_insert_instance';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    return withDoc(action, gate.project.id, params, ({ doc, catalog, editing, newId }) => {
      const named = typeof params.sceneId === 'string' && params.sceneId ? null : selectorOf(params.scene ?? params.sceneName);
      const scene = named ? findCatalogSceneBySelector(named, action, sceneOptions(catalog)) : null;
      if (scene && !scene.ok) return { refused: scene.errorResult };
      return editing.insertInstance(
        doc,
        catalog,
        {
          ...(scene ? { sceneId: scene.sceneId } : typeof params.sceneId === 'string' ? { sceneId: params.sceneId } : {}),
          ...(typeof params.variantId === 'string' ? { variantId: params.variantId } : {}),
          ...(typeof params.index === 'number' ? { index: params.index } : {}),
          ...(typeof params.lengthBars === 'number' ? { lengthBars: params.lengthBars } : {}),
          ...(typeof params.label === 'string' && params.label.trim() ? { label: params.label.trim() } : {}),
        },
        newId
      );
    });
  },
};

export const arrangement_move_instance: ToolDefinition = {
  name: 'arrangement_move_instance',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: { command: 'arrangement move', examples: ['sas run arrangement_move_instance -p index=3 -p toIndex=0', 'sas run arrangement_move_instance -p instance="Outro" -p toIndex=0'] },
  description: `Move an instance of a LOCAL arrangement to another timeline position.
INPUTS: ${INSTANCE_INPUT}; toIndex (0-based destination).
OUTPUTS: { changes: { timeline, dropped } }.`,
  inputSchema: { type: 'object', properties: { ...INSTANCE_PROPS, toIndex: { type: 'number', description: '0-based destination' } }, required: ['toIndex'] },
  outputSchema: commonOut(),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_move_instance';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    return withDoc(action, gate.project.id, params, ({ doc, catalog, editing }) => {
      const named = selectorOf(params.instance);
      const found = named ? findInstanceBySelector(named, action, instanceCandidates(editing, doc, catalog)) : null;
      if (found && !found.ok) return { refused: found.errorResult };
      return editing.moveInstance(doc, catalog, found ? { instanceId: found.instanceId } : instanceRef(params), typeof params.toIndex === 'number' ? params.toIndex : NaN);
    });
  },
};

export const arrangement_duplicate_instance: ToolDefinition = {
  name: 'arrangement_duplicate_instance',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: { command: 'arrangement duplicate-section', deprecatedCommands: ['arrangement duplicate'], examples: ['sas run arrangement_duplicate_instance -p index=1', 'sas run arrangement_duplicate_instance -p index=1 -p linked=true'] },
  description: `Copy an instance of a LOCAL arrangement. linked:false (default) = an independent copy with its own variant; linked:true = a linked copy sharing the variant (editing one edits both, like a repeated chorus).
INPUTS: ${INSTANCE_INPUT}; linked (optional boolean); toIndex (optional; default right after the source).
OUTPUTS: { changes: { created: { instanceId, variantId? }, timeline } }.`,
  inputSchema: {
    type: 'object',
    properties: { ...INSTANCE_PROPS, linked: { type: 'boolean', description: 'Share the variant (default false)' }, toIndex: { type: 'number', description: 'Destination (default: after the source)' } },
    required: [],
  },
  outputSchema: commonOut({ created: { type: 'object' } }),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_duplicate_instance';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    return withDoc(action, gate.project.id, params, ({ doc, catalog, editing, newId }) => {
      const named = selectorOf(params.instance);
      const found = named ? findInstanceBySelector(named, action, instanceCandidates(editing, doc, catalog)) : null;
      if (found && !found.ok) return { refused: found.errorResult };
      return editing.duplicateInstance(
        doc,
        catalog,
        found ? { instanceId: found.instanceId } : instanceRef(params),
        { linked: params.linked === true, ...(typeof params.toIndex === 'number' ? { toIndex: params.toIndex } : {}) },
        newId
      );
    });
  },
};

export const arrangement_delete_instance: ToolDefinition = {
  name: 'arrangement_delete_instance',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: { command: 'arrangement remove-section', deprecatedCommands: ['arrangement remove'], examples: ['sas run arrangement_delete_instance -p index=4'] },
  description: `Remove an instance from a LOCAL arrangement (undoable). Its variant is removed too unless another instance plays it or it is saved in the variant library. The scene itself is untouched.
INPUTS: ${INSTANCE_INPUT}.
OUTPUTS: { changes: { timeline, dropped } }.`,
  inputSchema: { type: 'object', properties: { ...INSTANCE_PROPS }, required: [] },
  outputSchema: commonOut(),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_delete_instance';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    return withDoc(action, gate.project.id, params, ({ doc, catalog, editing }) => {
      const named = selectorOf(params.instance);
      const found = named ? findInstanceBySelector(named, action, instanceCandidates(editing, doc, catalog)) : null;
      if (found && !found.ok) return { refused: found.errorResult };
      return editing.deleteInstance(doc, catalog, found ? { instanceId: found.instanceId } : instanceRef(params));
    });
  },
};

export const arrangement_resize_instance: ToolDefinition = {
  name: 'arrangement_resize_instance',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: { command: 'arrangement resize', examples: ['sas run arrangement_resize_instance -p index=2 -p lengthBars=16', 'sas run arrangement_resize_instance -p index=2 -p lengthBars=8 -p unlink=true'] },
  description: `Set how many bars an instance of a LOCAL arrangement plays (whole bars ≥ 1). Longer than the scene loop repeats the loop in phase (16 bars of a 4-bar scene = 4 passes); shorter cuts it. Layer masks are truncated / extended. Linked copies share the length: they resize too (reported in alsoAffects) unless unlink:true gives this instance its own copy first.
INPUTS: ${INSTANCE_INPUT}; lengthBars; unlink (optional boolean).
OUTPUTS: { changes: { timeline, alsoAffects?, created?: { variantId } } }.`,
  inputSchema: {
    type: 'object',
    properties: { ...INSTANCE_PROPS, lengthBars: { type: 'number', description: 'Whole bars (1..1024)' }, unlink: { type: 'boolean', description: 'Resize only this instance (unlink it from its copies first)' } },
    required: ['lengthBars'],
  },
  outputSchema: commonOut({ alsoAffects: { type: 'array' } }),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_resize_instance';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    return withDoc(action, gate.project.id, params, ({ doc, catalog, editing, newId }) => {
      const named = selectorOf(params.instance);
      const found = named ? findInstanceBySelector(named, action, instanceCandidates(editing, doc, catalog)) : null;
      if (found && !found.ok) return { refused: found.errorResult };
      return editing.resizeInstance(
        doc,
        catalog,
        found ? { instanceId: found.instanceId } : instanceRef(params),
        { lengthBars: typeof params.lengthBars === 'number' ? params.lengthBars : NaN, unlink: params.unlink === true },
        newId
      );
    });
  },
};

function playIntent(value: unknown): PlayIntent | undefined {
  if (value === 'on' || value === 'off' || value === 'default') return value;
  if (typeof value === 'string' && /^[01]+$/.test(value)) return { mask: value };
  return undefined;
}

function nullableNumber(value: unknown): number | null | undefined {
  if (value === null) return null;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** A fade shape param (S-104): 'default' / null → null (equal power); a name passes through (setLayer validates it). */
function curveParam(value: unknown): FadeCurve | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === 'default') return null;
  return typeof value === 'string' ? (value as FadeCurve) : undefined;
}

/** A gain envelope param (S-104): a list of {beat, db}, or a JSON string of one (the CLI's -p); null / [] clear. */
function gainEnvelopeParam(value: unknown): GainPoint[] | null | undefined | 'invalid' {
  if (value === undefined) return undefined;
  if (value === null) return null;
  let list: unknown = value;
  if (typeof value === 'string') {
    try {
      list = JSON.parse(value);
    } catch {
      return 'invalid';
    }
  }
  if (!Array.isArray(list)) return 'invalid';
  const points: GainPoint[] = [];
  for (const p of list) {
    if (!p || typeof p !== 'object') return 'invalid';
    const { beat, db } = p as { beat?: unknown; db?: unknown };
    if (typeof beat !== 'number' || typeof db !== 'number') return 'invalid';
    points.push({ beat, db });
  }
  return points;
}

/** The musician's words for where a layer's loop starts from, and the document's. */
const LAYER_PHASES = { section: 'host', entry: 'run', default: null } as const;

export const arrangement_set_instance: ToolDefinition = {
  name: 'arrangement_set_instance',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: {
    command: 'arrangement set-section',
    examples: [
      'sas run arrangement_set_instance -p index=2 -p label="Final chorus"',
      'sas run arrangement_set_instance -p instance="the second chorus" -p unlink=true',
      'sas run arrangement_set_instance -p index=0 -p saveAs="Sparse verse"',
    ],
  },
  description: `Rename a section (instance) of a LOCAL arrangement, give a linked copy its own layers, or keep a section's layers in the library: the editor's Rename, Make unique and Save to library. One undoable step for a call.
INPUTS: ${INSTANCE_INPUT}; label ('' or null = the scene's own name again); unlink (true = edits to it no longer change its linked copies); saveAs (a name in the library; arrangement_insert_instance puts it back with variantId).
OUTPUTS: { changes: { created?: { variantId }, timeline } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      ...INSTANCE_PROPS,
      label: { type: 'string', description: "The section's name ('' = the scene's own name)" },
      unlink: { type: 'boolean', description: 'true = its own copy of the layers' },
      saveAs: { type: 'string', description: 'Keep its layers in the library under this name' },
    },
    required: [],
  },
  outputSchema: commonOut({ created: { type: 'object' } }),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_set_instance';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    return withDoc(action, gate.project.id, params, ({ doc, catalog, editing, newId }) => {
      const named = selectorOf(params.instance);
      const found = named ? findInstanceBySelector(named, action, instanceCandidates(editing, doc, catalog)) : null;
      if (found && !found.ok) return { refused: found.errorResult };
      return editing.setInstance(
        doc,
        catalog,
        found ? { instanceId: found.instanceId } : instanceRef(params),
        {
          ...(typeof params.label === 'string' || params.label === null ? { label: params.label } : {}),
          ...(params.unlink === true ? { unlink: true } : {}),
          ...(typeof params.saveAs === 'string' ? { saveAs: params.saveAs } : {}),
        },
        newId
      );
    });
  },
};

export const arrangement_set_layer: ToolDefinition = {
  name: 'arrangement_set_layer',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: {
    command: 'arrangement layer',
    examples: [
      'sas run arrangement_set_layer -p index=2 -p trackId=<track> -p play=off',
      'sas run arrangement_set_layer -p index=2 -p trackId=<track> -p fromBar=5',
      'sas run arrangement_set_layer -p index=0 -p trackId=<track> -p fadeInBeats=8 -p gainDb=-3',
      'sas run arrangement_set_layer -p instance="the second chorus" -p track=kick -p play=off',
      'sas run arrangement_set_layer -p index=1 -p track=pad -p fadeOutBeats=8 -p fadeOutCurve=sCurve',
      `sas run arrangement_set_layer -p index=1 -p track=pad -p gainEnvelope='[{"beat":0,"db":0},{"beat":16,"db":-12}]'`,
    ],
  },
  description: `Change one LAYER (track) inside one instance of a LOCAL arrangement: mute/unmute it, make it enter or leave at a bar, fade it (and shape the fade), offset its level, or draw a gain envelope over it. Any track of the project can play in any instance (a "guest" from another scene plays in its own mix, at the instance's bars). Linked copies of the instance change too (alsoAffects).
INPUTS:
- ${INSTANCE_INPUT} (or variantId) — the instance;
- trackId, or track by name ("kick", "the pad") — the layer: the instance's own scene first, else any scene's (a guest); add scene ("Verse") to pick another scene's layer of the same name;
- play: 'on' | 'off' | 'default' | a bar mask of 0/1 per bar (e.g. '00001111');
- fromBar / toBar (1-based, inclusive; either end optional) — on only for those bars ("enter at bar 5" = fromBar 5);
- fadeInBeats / fadeOutBeats — fades at each run's edges, in quarter notes (0 or null clears) — the layer's default: a clip with its own fades (arrangement_set_clip) keeps them;
- fadeInCurve / fadeOutCurve — the fade's shape: 'equalPower' (the default) | 'linear' | 'exponential' | 'sCurve' ('default' or null resets);
- gainDb — ±24 dB on top of the track fader (0 or null clears) — likewise the default for clips without their own level (arrangement_set_clip sets one clip's);
- gainEnvelope — a list of { beat, db } points in quarter notes from the section's start, linear in dB between points, held beyond the ends, ±24 dB on top of gainDb, at most 256 ([] or null clears);
- phase — where the layer's loop starts from: 'section' (at the section's first bar) | 'entry' (where the layer comes in) | 'default';
- reset — true puts the layer back as the scene has it, before anything else in this call;
OUTPUTS: { changes: { timeline, alsoAffects?, dropped } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      ...INSTANCE_PROPS,
      variantId: { type: 'string', description: 'Or the variant directly' },
      trackId: { type: 'string', description: 'The layer (track id)' },
      track: { type: 'string', description: 'Or the layer by name ("kick")' },
      scene: { type: 'string', description: "Narrows a named track to one scene's layers" },
      play: { type: 'string', description: "'on' | 'off' | 'default' | a 0/1 bar mask" },
      fromBar: { type: 'number', description: 'On from this bar (1-based)' },
      toBar: { type: 'number', description: 'On through this bar (inclusive)' },
      fadeInBeats: { type: 'number', description: 'Fade-in in quarter notes (0 clears)' },
      fadeOutBeats: { type: 'number', description: 'Fade-out in quarter notes (0 clears)' },
      fadeInCurve: { type: 'string', enum: ['equalPower', 'linear', 'exponential', 'sCurve', 'default'], description: "The fade-in's shape ('default' = equalPower)" },
      fadeOutCurve: { type: 'string', enum: ['equalPower', 'linear', 'exponential', 'sCurve', 'default'], description: "The fade-out's shape ('default' = equalPower)" },
      gainDb: { type: 'number', description: 'Level offset, ±24 dB (0 clears)' },
      gainEnvelope: {
        type: 'array',
        items: { type: 'object', properties: { beat: { type: 'number' }, db: { type: 'number' } }, required: ['beat', 'db'] },
        description: 'Gain envelope points { beat (quarter notes from the section start), db (±24) } — [] clears; a JSON string works too',
      },
      phase: { type: 'string', enum: ['section', 'entry', 'default'], description: "Where the layer's loop starts from" },
      reset: { type: 'boolean', description: 'true = everything set on this layer here goes first' },
    },
    required: [],
  },
  outputSchema: commonOut({ alsoAffects: { type: 'array' } }),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_set_layer';
    if (params.play !== undefined && playIntent(params.play) === undefined) {
      const remediation = mkRemediation('unsupported_value', { reason: "play must be 'on', 'off', 'default' or a 0/1 bar mask." });
      return { success: false, action, message: remediation.reason, error: 'invalid_play', remediation };
    }
    const namedTrack = typeof params.trackId === 'string' && params.trackId ? null : selectorOf(params.track ?? params.trackName);
    if (!namedTrack && !(typeof params.trackId === 'string' && params.trackId)) {
      const remediation = mkRemediation('unsupported_value', { reason: 'Name the layer: trackId, or track (its name, e.g. "kick").', cli: GET_STEP.cli, mcp: GET_STEP.mcp });
      return { success: false, action, message: remediation.reason, error: 'missing_track', remediation };
    }
    const phase = params.phase === undefined ? undefined : LAYER_PHASES[String(params.phase) as keyof typeof LAYER_PHASES];
    if (params.phase !== undefined && phase === undefined) {
      const remediation = mkRemediation('unsupported_value', { reason: "phase must be 'section', 'entry' or 'default'." });
      return { success: false, action, message: remediation.reason, error: 'invalid_phase', remediation };
    }
    const envelope = gainEnvelopeParam(params.gainEnvelope);
    if (envelope === 'invalid') {
      const remediation = mkRemediation('unsupported_value', {
        reason: 'gainEnvelope must be a list of { beat, db } points (or a JSON string of one); [] or null clears it.',
      });
      return { success: false, action, message: remediation.reason, error: 'invalid_gain_envelope', remediation };
    }
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    return withDoc(action, gate.project.id, params, ({ doc, catalog, editing }) => {
      const variantId = typeof params.variantId === 'string' && params.variantId ? params.variantId : null;
      const named = variantId ? null : selectorOf(params.instance);
      const found = named ? findInstanceBySelector(named, action, instanceCandidates(editing, doc, catalog)) : null;
      if (found && !found.ok) return { refused: found.errorResult };
      const ref = found ? { instanceId: found.instanceId } : instanceRef(params);
      let trackId = typeof params.trackId === 'string' ? params.trackId : '';
      if (namedTrack) {
        const sceneSel = selectorOf(params.scene ?? params.sceneName);
        const scene = sceneSel ? findCatalogSceneBySelector(sceneSel, action, sceneOptions(catalog)) : null;
        if (scene && !scene.ok) return { refused: scene.errorResult };
        // The instance's own scene first; any scene's layer (a guest) when none matches there.
        const home = scene ? scene.sceneId : hostSceneOf(editing, doc, catalog, variantId, ref);
        const layer = findCatalogLayerBySelector(namedTrack, action, layerOptions(catalog, home), scene ? [] : layerOptions(catalog));
        if (!layer.ok) return { refused: layer.errorResult };
        trackId = layer.trackId;
      }
      return editing.setLayer(
        doc,
        catalog,
        variantId ? { variantId } : { instance: ref },
        {
          trackId,
          ...(playIntent(params.play) !== undefined ? { play: playIntent(params.play) } : {}),
          ...(typeof params.fromBar === 'number' ? { fromBar: params.fromBar } : {}),
          ...(typeof params.toBar === 'number' ? { toBar: params.toBar } : {}),
          ...(nullableNumber(params.fadeInBeats) !== undefined ? { fadeInBeats: nullableNumber(params.fadeInBeats) } : {}),
          ...(nullableNumber(params.fadeOutBeats) !== undefined ? { fadeOutBeats: nullableNumber(params.fadeOutBeats) } : {}),
          ...(nullableNumber(params.gainDb) !== undefined ? { gainDb: nullableNumber(params.gainDb) } : {}),
          ...(curveParam(params.fadeInCurve) !== undefined ? { fadeInCurve: curveParam(params.fadeInCurve) } : {}),
          ...(curveParam(params.fadeOutCurve) !== undefined ? { fadeOutCurve: curveParam(params.fadeOutCurve) } : {}),
          ...(envelope !== undefined ? { gainEnvelope: envelope } : {}),
          ...(phase !== undefined ? { phase } : {}),
          ...(params.reset === true ? { reset: true } : {}),
        }
      );
    });
  },
};

export const arrangement_fade_section: ToolDefinition = {
  name: 'arrangement_fade_section',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: {
    command: 'arrangement fade-section',
    examples: [
      'sas run arrangement_fade_section -p instance="the last chorus" -p edge=out -p bars=2',
      'sas run arrangement_fade_section -p index=0 -p edge=in -p beats=8',
      'sas run arrangement_fade_section -p instance="Verse (2)" -p edge=in -p beats=0',
    ],
  },
  description: `Fade a whole SECTION (instance) of a LOCAL arrangement in or out — the editor's "Fade in section" / "Fade out section", one undoable step. Every layer that starts at the section's first bar (in) or ends at its last bar (out) gets an equal-power fade; a layer that carries on across that boundary (it plays on both sides) has no edge there and is left alone (the notes say so). Each fade is clamped to its run. Fades live on the section's variant, so linked copies change too (alsoAffects). For one layer's fades use arrangement_set_layer; for one clip's, arrangement_set_clip (a clip with its own fade at that edge keeps it).
INPUTS: ${INSTANCE_INPUT}; edge: 'in' | 'out'; bars (whole bars of the section's meter) OR beats (quarter notes) — 0 removes the fades.
OUTPUTS: { changes: { faded (track ids), notes, alsoAffects?, timeline } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      ...INSTANCE_PROPS,
      edge: { type: 'string', enum: ['in', 'out'], description: "'in' (fade in at the section's start) or 'out' (fade out at its end)" },
      bars: { type: 'number', description: 'Fade length in bars (0 removes)' },
      beats: { type: 'number', description: 'Or in quarter notes (0 removes)' },
    },
    required: ['edge'],
  },
  outputSchema: commonOut({ faded: { type: 'array' }, notes: { type: 'array' }, alsoAffects: { type: 'array' } }),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_fade_section';
    const edge = params.edge === 'in' || params.edge === 'out' ? params.edge : null;
    const length = typeof params.bars === 'number' ? { bars: params.bars } : typeof params.beats === 'number' ? { beats: params.beats } : null;
    if (!edge || !length) {
      const remediation = mkRemediation('unsupported_value', {
        reason: !edge ? "edge must be 'in' or 'out'." : 'Give the fade length: bars or beats (0 removes the fades).',
      });
      return { success: false, action, message: remediation.reason, error: !edge ? 'invalid_edge' : 'missing_length', remediation };
    }
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    let notes: string[] = [];
    let faded: string[] = [];
    const result = await withDoc(action, gate.project.id, params, ({ doc, catalog, editing }) => {
      const named = selectorOf(params.instance);
      const found = named ? findInstanceBySelector(named, action, instanceCandidates(editing, doc, catalog)) : null;
      if (found && !found.ok) return { refused: found.errorResult };
      const plan = editing.sectionFade(doc, catalog, found ? { instanceId: found.instanceId } : instanceRef(params), edge, length);
      if (!plan.ok) return plan;
      notes = plan.notes;
      faded = plan.faded;
      if (plan.ops.length === 0) {
        const remediation = mkRemediation('unsupported_value', { reason: `No change: ${plan.notes.join('; ')}.`, cli: GET_STEP.cli, mcp: GET_STEP.mcp });
        return { refused: { success: false, action, message: remediation.reason, error: 'no_change', remediation, changes: { notes: plan.notes } } };
      }
      return plan;
    });
    if (!result.success) return result;
    return {
      ...result,
      message: `${result.message}${notes.length > 0 ? ` ${notes.map((n) => n[0].toUpperCase() + n.slice(1)).join('. ')}.` : ''}`,
      changes: { ...(result.changes ?? {}), faded, notes },
    };
  },
};

// ---------------------------------------------------------------------------
// Placed treatments (S-094)
// ---------------------------------------------------------------------------

function paramText(key: string, spec: TreatmentParamSpec): string {
  const range = spec.kind === 'enum' ? spec.values.join('|') : `${spec.kind === 'int' ? 'int ' : ''}${spec.min}–${spec.max}`;
  return `${key} (${range}${spec.default !== undefined ? `, default ${spec.default}` : ''})`;
}

/** In the contract, but no engine plays them yet: placing one is refused (`treatment_not_played`). Empty this when one does. */
const NO_ENGINE_PLAYS: readonly string[] = ['crash_wash', 'impact_hit'];

/** Every type with its params, from the contract's TREATMENT_SPECS (the editor's palette). */
const TREATMENT_TYPES_TEXT = Object.values(TREATMENT_SPECS)
  .map((s) => {
    const params = Object.entries(s.params).map(([k, v]) => paramText(k, v));
    const what = s.mode === 'replace' ? 'replaces the lane' : 'adds on top';
    const where = s.source === 'asset' ? ', on a mix-assets layer' : '';
    const refused = NO_ENGINE_PLAYS.includes(s.type) ? '; NOT AVAILABLE YET: refused, use a mix-assets hit instead' : '';
    return `  - ${s.type} — ${s.label} (${what}${where}${refused})${params.length > 0 ? `; params: ${params.join(', ')}` : ''}`;
  })
  .join('\n');

/** A treatment tool with no layer named. */
function missingLayer(action: string): OperationResult {
  const remediation = mkRemediation('unsupported_value', { reason: 'Name the layer: track (e.g. "kick"), trackId, or asset (a mix-assets hit / riser by name).', cli: GET_STEP.cli, mcp: GET_STEP.mcp });
  return { success: false, action, message: remediation.reason, error: 'missing_track', remediation };
}

/** The project's mix-assets layers (hits, shots, risers) as layer options. */
function assetOptions(catalog: SceneCatalog): CatalogLayerOption[] {
  return layerOptions(catalog).filter((l) => catalog.tracks.some((t) => String(t.id) === l.id && t.assetKind));
}

/** The engine did not say what it plays: asked again later. */
function engineSilent(action: string): OperationResult {
  const reason = 'The engine did not answer which treatments it plays. Try again.';
  return { success: false, action, message: reason, error: 'engine_error', remediation: mkRemediation('engine_unreachable', { reason, retryable: true }) };
}

function notPlayed(action: string, type: string, plays: readonly string[]): OperationResult {
  const label = TREATMENT_SPECS[type as keyof typeof TREATMENT_SPECS].label;
  const reason = `${label} is not available yet: this engine does not play it.`;
  const remediation = mkRemediation('unsupported_value', { reason, fix: plays.length > 0 ? `Use one it plays: ${plays.join(', ')}.` : 'Update Lab.' });
  return { success: false, action, message: reason, error: 'treatment_not_played', remediation };
}

function noAssets(action: string): OperationResult {
  const remediation = mkRemediation('track_not_found', { reason: 'This project has no mix-assets layers (hits, shots, risers) to place.' });
  return { success: false, action, message: remediation.reason, error: 'no_assets', remediation };
}

const TREATMENT_LAYER_PROPS = {
  variantId: { type: 'string', description: 'Or the variant directly' },
  track: { type: 'string', description: 'The layer by name ("kick", "the pad")' },
  trackId: { type: 'string', description: 'Or the layer by id' },
  scene: { type: 'string', description: "Narrows a named track to one scene's layers" },
  asset: { type: 'string', description: 'Or a mix-assets layer by name (a hit / shot / riser); implies its asset type' },
};

export const arrangement_place_treatment: ToolDefinition = {
  name: 'arrangement_place_treatment',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: {
    command: 'arrangement treatment',
    examples: [
      'sas run arrangement_place_treatment -p instance="Chorus (2)" -p track=kick -p type=fill_roll16 -p bar=8',
      'sas run arrangement_place_treatment -p instance="the verse" -p track=pad -p type=hp_sweep -p bar=5 -p bars=4',
      'sas run arrangement_place_treatment -p instance="the drop" -p asset="impact" -p bar=1',
    ],
  },
  description: `Place a TREATMENT on one layer in one instance of a LOCAL arrangement — what the editor can place: fills, stutters, reverses, gaps, filter sweeps, tape stops, bar loops, and mix-assets hits / shots / risers. It plays in the arrangement, its exports and the cloud; linked copies of the instance play it too (alsoAffects). "replace" types silence the lane under them (two on one lane can't overlap); "add" types play on top.
INPUTS:
- ${INSTANCE_INPUT} (or variantId) — the instance;
- track by name ("kick"), trackId, or asset (a mix-assets layer by name — its type follows from the asset: hit → asset_hit, shot → asset_shot, riser → asset_riser);
- type — one of:
${TREATMENT_TYPES_TEXT}
- bar — 1-based bar within the instance (a riser resolves at the END of its bar);
- bars — the span of a sweep or a bar loop (its bars param);
- params — the type's params above (absent → defaults);
OUTPUTS: { changes: { treatmentId, timeline, alsoAffects?, dropped } }. arrangement_get lists each layer's treatments (ids for arrangement_remove_treatment).`,
  inputSchema: {
    type: 'object',
    properties: {
      ...INSTANCE_PROPS,
      ...TREATMENT_LAYER_PROPS,
      type: { type: 'string', enum: Object.keys(TREATMENT_SPECS), description: 'The treatment type (see the description)' },
      bar: { type: 'number', description: '1-based bar within the instance' },
      bars: { type: 'number', description: 'Span of a sweep or bar loop' },
      params: { type: 'object', description: "The type's params (absent → defaults)" },
    },
    required: ['bar'],
  },
  outputSchema: commonOut({ treatmentId: { type: 'string' }, alsoAffects: { type: 'array' } }),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_place_treatment';
    if (typeof params.bar !== 'number') {
      const remediation = mkRemediation('unsupported_value', { reason: 'bar is required: the 1-based bar within the instance.' });
      return { success: false, action, message: remediation.reason, error: 'missing_bar', remediation };
    }
    if (params.params !== undefined && (typeof params.params !== 'object' || params.params === null || Array.isArray(params.params))) {
      const remediation = mkRemediation('unsupported_value', { reason: 'params must be an object of the type\'s params (e.g. { "repeats": 6 }).' });
      return { success: false, action, message: remediation.reason, error: 'invalid_params', remediation };
    }
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    let treatmentId = '';
    return withDoc(action, gate.project.id, params, async ({ t, doc, catalog, editing, newId }) => {
      // The instance: variantId, a name, instanceId or index.
      const variantId = typeof params.variantId === 'string' && params.variantId ? params.variantId : null;
      const namedInstance = variantId ? null : selectorOf(params.instance);
      const inst = namedInstance ? findInstanceBySelector(namedInstance, action, instanceCandidates(editing, doc, catalog)) : null;
      if (inst && !inst.ok) return { refused: inst.errorResult };
      const ref = inst ? { instanceId: inst.instanceId } : instanceRef(params);
      // The layer: an asset by name (its type follows), trackId, or a track by name.
      let trackId = typeof params.trackId === 'string' ? params.trackId : '';
      let assetKind: 'hit' | 'riser' | 'shot' | undefined;
      const assetName = selectorOf(params.asset);
      const namedTrack = assetName || trackId ? null : selectorOf(params.track ?? params.trackName);
      if (assetName) {
        if (assetOptions(catalog).length === 0) return { refused: noAssets(action) };
        const asset = findCatalogLayerBySelector(assetName, action, assetOptions(catalog), []);
        if (!asset.ok) return { refused: asset.errorResult };
        trackId = asset.trackId;
        assetKind = catalog.tracks.find((t) => String(t.id) === trackId)?.assetKind ?? undefined;
      } else if (namedTrack) {
        const sceneSel = selectorOf(params.scene ?? params.sceneName);
        const scene = sceneSel ? findCatalogSceneBySelector(sceneSel, action, sceneOptions(catalog)) : null;
        if (scene && !scene.ok) return { refused: scene.errorResult };
        // The instance's own scene first; any scene's layer (a guest) when none matches there.
        const home = scene ? scene.sceneId : hostSceneOf(editing, doc, catalog, variantId, ref);
        const layer = findCatalogLayerBySelector(namedTrack, action, layerOptions(catalog, home), scene ? [] : layerOptions(catalog));
        if (!layer.ok) return { refused: layer.errorResult };
        trackId = layer.trackId;
      }
      if (!trackId) return { refused: missingLayer(action) };
      const type = selectorOf(params.type) ?? (assetKind ? assetTreatmentType(assetKind) : null);
      if (!type) {
        const remediation = mkRemediation('unsupported_value', { reason: `Name the treatment type: one of ${Object.keys(TREATMENT_SPECS).join(', ')}.` });
        return { refused: { success: false, action, message: remediation.reason, error: 'missing_type', remediation } };
      }
      // Never one that would stay silent: the running engine names what it plays.
      const plays = t.ws.playableTreatments ? await t.ws.playableTreatments() : undefined;
      if (plays === null) return { refused: engineSilent(action) };
      if (plays && type in TREATMENT_SPECS && !plays.includes(type)) return { refused: notPlayed(action, type, plays) };
      treatmentId = newId();
      return editing.placeTreatment(doc, catalog, variantId ? { variantId } : { instance: ref }, {
        trackId,
        type,
        bar: params.bar as number,
        ...(typeof params.bars === 'number' ? { bars: params.bars } : {}),
        ...(params.params ? { params: params.params as Record<string, unknown> } : {}),
        id: treatmentId,
      });
    }).then((r: OperationResult): OperationResult => (r.success ? { ...r, changes: { ...(r.changes ?? {}), treatmentId } } : r));
  },
};

export const arrangement_remove_treatment: ToolDefinition = {
  name: 'arrangement_remove_treatment',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: {
    command: 'arrangement untreat',
    examples: [
      'sas run arrangement_remove_treatment -p instance="Chorus (2)" -p track=kick -p bar=8',
      'sas run arrangement_remove_treatment -p index=1 -p track=pad -p treatmentId=<id>',
    ],
  },
  description: `Remove a placed TREATMENT from one layer in one instance of a LOCAL arrangement (linked copies lose it too).
INPUTS:
- ${INSTANCE_INPUT} (or variantId) — the instance;
- track by name ("kick"), trackId, or asset (a mix-assets layer by name);
- treatmentId (from arrangement_get), or bar — the treatment covering that bar (add type to pick one of several);
OUTPUTS: { changes: { timeline, alsoAffects?, dropped } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      ...INSTANCE_PROPS,
      ...TREATMENT_LAYER_PROPS,
      treatmentId: { type: 'string', description: 'The treatment (from arrangement_get)' },
      bar: { type: 'number', description: 'Or the bar it covers' },
      type: { type: 'string', enum: Object.keys(TREATMENT_SPECS), description: 'Narrows bar to one type' },
    },
    required: [],
  },
  outputSchema: commonOut({ alsoAffects: { type: 'array' } }),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_remove_treatment';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    return withDoc(action, gate.project.id, params, ({ doc, catalog, editing }) => {
      const variantId = typeof params.variantId === 'string' && params.variantId ? params.variantId : null;
      const namedInstance = variantId ? null : selectorOf(params.instance);
      const inst = namedInstance ? findInstanceBySelector(namedInstance, action, instanceCandidates(editing, doc, catalog)) : null;
      if (inst && !inst.ok) return { refused: inst.errorResult };
      const ref = inst ? { instanceId: inst.instanceId } : instanceRef(params);
      let trackId = typeof params.trackId === 'string' ? params.trackId : '';
      const assetName = selectorOf(params.asset);
      const namedTrack = assetName || trackId ? null : selectorOf(params.track ?? params.trackName);
      if (assetName) {
        if (assetOptions(catalog).length === 0) return { refused: noAssets(action) };
        const asset = findCatalogLayerBySelector(assetName, action, assetOptions(catalog), []);
        if (!asset.ok) return { refused: asset.errorResult };
        trackId = asset.trackId;
      } else if (namedTrack) {
        const sceneSel = selectorOf(params.scene ?? params.sceneName);
        const scene = sceneSel ? findCatalogSceneBySelector(sceneSel, action, sceneOptions(catalog)) : null;
        if (scene && !scene.ok) return { refused: scene.errorResult };
        const home = scene ? scene.sceneId : hostSceneOf(editing, doc, catalog, variantId, ref);
        const layer = findCatalogLayerBySelector(namedTrack, action, layerOptions(catalog, home), scene ? [] : layerOptions(catalog));
        if (!layer.ok) return { refused: layer.errorResult };
        trackId = layer.trackId;
      }
      if (!trackId) return { refused: missingLayer(action) };
      return editing.removeTreatment(doc, catalog, variantId ? { variantId } : { instance: ref }, {
        trackId,
        ...(typeof params.treatmentId === 'string' && params.treatmentId ? { treatmentId: params.treatmentId } : {}),
        ...(typeof params.bar === 'number' ? { bar: params.bar } : {}),
        ...(selectorOf(params.type) ? { type: selectorOf(params.type) as string } : {}),
      });
    });
  },
};

// ---------------------------------------------------------------------------
// Copy / paste (S-097, D-048)
// ---------------------------------------------------------------------------

type Refusal = { refused: OperationResult };
type InstanceFound = ReturnType<typeof findInstanceBySelector>;
type LayerFound = ReturnType<typeof findCatalogLayerBySelector>;

/** The name resolvers a handler hands the shared parsers (the calls stay in the tool, for its prereqs). */
interface Finders {
  instance(name: string): InstanceFound;
  layer(name: string, homeSceneId: string | null): LayerFound;
}

function refuse(action: string, reason: string, error = 'invalid'): Refusal {
  const remediation = mkRemediation('unsupported_value', { reason, cli: GET_STEP.cli, mcp: GET_STEP.mcp });
  return { refused: { success: false, action, message: reason, error, remediation } };
}

function isRefusal<T>(v: T | Refusal): v is Refusal {
  return typeof v === 'object' && v !== null && 'refused' in v;
}

function objectOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

// ---------------------------------------------------------------------------
// Beats (S-373, contract 0.12.0): the meter's notated beat, 1-based — eighths
// in 6/8 — the same cells the contract's region edits read and write.
// ---------------------------------------------------------------------------

/** The instance holding song bar `bar`, or undefined past the song. */
function slotAtBar(slots: TimelineSlot[], bar: number): TimelineSlot | undefined {
  return slots.find((s) => bar >= s.startBar && bar < s.startBar + s.lengthBars);
}

/** Beats per bar of a slot: its scene's meter (the contract's fallback for a missing scene). */
function slotBeats(slot: TimelineSlot): number {
  return beatsPerBar(slot.scene?.meter ?? MISSING_SCENE_METER);
}

/** An optional beat of song bar `bar`: undefined when not given, else 1 … its meter's beats (or a refusal). */
function beatFromSpec(action: string, value: unknown, name: string, bar: number, slots: TimelineSlot[]): number | undefined | Refusal {
  if (value === undefined || value === null) return undefined;
  const slot = slotAtBar(slots, bar);
  if (!slot) return refuse(action, `Song bar ${bar} is past the end of the arrangement.`);
  const per = slotBeats(slot);
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > per) {
    return refuse(action, `${name} is a beat of bar ${bar} (${slot.scene?.meter ?? MISSING_SCENE_METER}): a whole number from 1 to ${per} — the meter's beat, eighths in 6/8.`);
  }
  return value;
}

/** "9" for a downbeat, "9.3" for a beat inside the bar. */
function barBeat(bar: number, beat: number | undefined): string {
  return beat !== undefined && beat > 1 ? `${bar}.${beat}` : String(bar);
}

/**
 * A span's bars for a message: "bars 9–12", or with beats "bars 9.3–12.2". `songToBar`: the song bar of
 * its last bar when the span is counted within an instance (its meter gives the default last beat).
 */
function spanWhere(span: Pick<RegionSpan, 'fromBar' | 'toBar' | 'fromBeat' | 'toBeat'>, slots: TimelineSlot[], songToBar = span.toBar): string {
  if (span.fromBeat === undefined && span.toBeat === undefined) return `bars ${span.fromBar}–${span.toBar}`;
  const last = slotAtBar(slots, songToBar);
  const toBeat = span.toBeat ?? (last ? slotBeats(last) : 1);
  return `bars ${span.fromBar}.${span.fromBeat ?? 1}–${span.toBar}.${toBeat}`;
}

/**
 * The beat line right after a selection (S-373: a selection can end inside a bar) as song bar + beat,
 * or null when it ends at the song's end. Cells follow each instance's meter, as the contract counts them.
 */
function afterSelection(selection: RegionSelection, slots: TimelineSlot[]): { bar: number; beat: number } | null {
  const starts: number[] = [];
  let total = 0;
  for (const s of slots) {
    starts.push(total);
    total += s.lengthBars * slotBeats(s);
  }
  const cellOf = (bar: number, beat: number): number | null => {
    const k = slots.findIndex((s) => bar >= s.startBar && bar < s.startBar + s.lengthBars);
    return k < 0 ? null : starts[k] + (bar - slots[k].startBar) * slotBeats(slots[k]) + beat - 1;
  };
  let end = -1;
  for (const sp of selection.spans) {
    const slot = slotAtBar(slots, sp.toBar);
    const last = slot ? cellOf(sp.toBar, sp.toBeat ?? slotBeats(slot)) : null;
    if (last !== null) end = Math.max(end, last + 1);
  }
  if (end < 0 || end >= total) return null;
  for (let k = slots.length - 1; k >= 0; k--) {
    if (end < starts[k]) continue;
    const per = slotBeats(slots[k]);
    const local = end - starts[k];
    return { bar: slots[k].startBar + Math.floor(local / per), beat: (local % per) + 1 };
  }
  return null;
}

/** An instance named in `spec` (instance by name, instanceId or index): its timeline slot; null when none is named. */
function slotFromSpec(action: string, spec: Record<string, unknown>, slots: TimelineSlot[], find: Finders): TimelineSlot | Refusal | null {
  if (typeof spec.instanceId === 'string' && spec.instanceId) {
    return slots.find((s) => String(s.instance.id) === spec.instanceId) ?? refuse(action, `No instance ${spec.instanceId} in this arrangement.`, 'unknown_instance');
  }
  const name = selectorOf(spec.instance);
  if (name) {
    const found = find.instance(name);
    if (!found.ok) return { refused: found.errorResult };
    return slots.find((s) => String(s.instance.id) === found.instanceId) ?? refuse(action, `No instance ${name}.`, 'unknown_instance');
  }
  if (typeof spec.index === 'number') {
    return slots[spec.index] ?? refuse(action, `No instance at index ${spec.index} (0..${slots.length - 1}).`, 'unknown_instance');
  }
  return null;
}

/** The layers named in `spec` (tracks: [...], track, trackId): the instance's own scene first, else any scene's. */
function tracksFromSpec(action: string, spec: Record<string, unknown>, slot: TimelineSlot | null, find: Finders): string[] | Refusal {
  const ids: string[] = [];
  if (typeof spec.trackId === 'string' && spec.trackId) ids.push(spec.trackId);
  const names = [...(Array.isArray(spec.tracks) ? spec.tracks : []), ...(spec.track !== undefined ? [spec.track] : [])];
  for (const n of names) {
    const name = selectorOf(n);
    if (!name) continue;
    const layer = find.layer(name, slot ? String(slot.variant.sceneId) : null);
    if (!layer.ok) return { refused: layer.errorResult };
    ids.push(layer.trackId);
  }
  if (ids.length === 0) return refuse(action, 'Name the layer(s): track ("kick"), tracks (["kick", "bass"]) or trackId.', 'missing_track');
  return [...new Set(ids)];
}

/**
 * A region: layers over bars. With an instance, fromBar / toBar count within
 * it (default: all of it); without one they are song bars (1-based) and required.
 * S-373: fromBeat / toBeat (optional, 1-based, the meter's beat) start the
 * region on a beat of its first bar and end it after a beat of its last;
 * absent, the region is whole bars, exactly as before.
 */
function regionFromSpec(action: string, spec: Record<string, unknown>, slots: TimelineSlot[], find: Finders): { selection: RegionSelection; where: string } | Refusal {
  const slot = slotFromSpec(action, spec, slots, find);
  if (isRefusal(slot)) return slot;
  const tracks = tracksFromSpec(action, spec, slot, find);
  if (isRefusal(tracks)) return tracks;
  const totalBars = slots.reduce((n, s) => n + s.lengthBars, 0);
  let from: number;
  let to: number;
  if (slot) {
    const a = typeof spec.fromBar === 'number' ? spec.fromBar : 1;
    const b = typeof spec.toBar === 'number' ? spec.toBar : slot.lengthBars;
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b > slot.lengthBars || a > b) {
      return refuse(action, `fromBar / toBar count within ${slot.label}: 1 ≤ fromBar ≤ toBar ≤ ${slot.lengthBars}.`);
    }
    from = slot.startBar + a - 1;
    to = slot.startBar + b - 1;
  } else {
    if (typeof spec.fromBar !== 'number' || typeof spec.toBar !== 'number') {
      return refuse(action, 'Give an instance (the region is its bars, or fromBar / toBar within it), or song bars fromBar / toBar.');
    }
    from = spec.fromBar;
    to = spec.toBar;
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to > totalBars || from > to) {
      return refuse(action, `Song bars must satisfy 1 ≤ fromBar ≤ toBar ≤ ${totalBars}.`);
    }
  }
  const fromBeat = beatFromSpec(action, spec.fromBeat, 'fromBeat', from, slots);
  if (isRefusal(fromBeat)) return fromBeat;
  const toBeat = beatFromSpec(action, spec.toBeat, 'toBeat', to, slots);
  if (isRefusal(toBeat)) return toBeat;
  if (from === to && fromBeat !== undefined && toBeat !== undefined && fromBeat > toBeat) {
    return refuse(action, `In one bar fromBeat (${fromBeat}) can't come after toBeat (${toBeat}).`);
  }
  const beats = { ...(fromBeat !== undefined ? { fromBeat } : {}), ...(toBeat !== undefined ? { toBeat } : {}) };
  const span = { fromBar: from, toBar: to, ...beats };
  const local = slot ? { fromBar: from - slot.startBar + 1, toBar: to - slot.startBar + 1, ...beats } : span;
  const named = spec.fromBar !== undefined || spec.toBar !== undefined || fromBeat !== undefined || toBeat !== undefined;
  return {
    selection: { spans: tracks.map((trackId) => ({ trackId: asTrackId(trackId), ...span })) },
    where: slot ? `${slot.label}${named ? ` ${spanWhere(local, slots, to)}` : ''}` : spanWhere(span, slots),
  };
}

/**
 * One layer's piece around a bar: a RUN (the continuous on-bars, "the 16-bar
 * kick") or a CLIP (S-118, contract 0.7.0: the run cut at clip boundaries —
 * every section start (S-120) and every split — the piece the editor selects
 * with a click; a pasted or duplicated piece is its own clip).
 */
function pieceFromSpec(
  action: string,
  kind: 'run' | 'clip',
  spec: Record<string, unknown>,
  doc: ArrangementDoc,
  catalog: SceneCatalog,
  slots: TimelineSlot[],
  find: Finders
): { selection: RegionSelection; where: string } | Refusal {
  const slot = slotFromSpec(action, spec, slots, find);
  if (isRefusal(slot)) return slot;
  const tracks = tracksFromSpec(action, spec, slot, find);
  if (isRefusal(tracks)) return tracks;
  if (tracks.length !== 1) return refuse(action, `A ${kind} is one layer: name one track.`);
  const trackId = asTrackId(tracks[0]);
  let bar: number | null = null;
  if (slot) {
    if (typeof spec.bar === 'number') bar = slot.startBar + spec.bar - 1;
    else {
      // The layer's first sounding bar in the instance.
      const bars = layerBars(doc, catalog, trackId);
      for (let b = slot.startBar; b < slot.startBar + slot.lengthBars; b++) if (bars[b - 1]?.on) { bar = b; break; }
      if (bar === null) return refuse(action, `That layer doesn't play in ${slot.label}.`, 'nothing_to_copy');
    }
  } else if (typeof spec.bar === 'number') bar = spec.bar;
  if (bar === null) return refuse(action, `Name where the ${kind} is: an instance, or a song bar.`);
  // S-373: a beat of that bar picks the piece there (a clip can start or end inside a bar).
  if (spec.beat !== undefined && typeof spec.bar !== 'number') return refuse(action, `beat is a beat of bar: give bar too.`);
  const beat = beatFromSpec(action, spec.beat, 'beat', bar, slots);
  if (isRefusal(beat)) return beat;
  const span = kind === 'clip' ? clipRegion(doc, catalog, trackId, bar, beat) : runRegion(doc, catalog, trackId, bar, beat);
  if (!span) return refuse(action, `That layer is off at song bar ${barBeat(bar, beat)}.`, 'nothing_to_copy');
  return { selection: { spans: [span] }, where: spanWhere(span, slots) };
}

/** Instances named in a list (names, ids or indexes), in timeline order. */
function sectionsFromSpec(action: string, list: unknown, slots: TimelineSlot[], find: Finders): InstanceId[] | Refusal {
  const items = Array.isArray(list) ? list : list !== undefined ? [list] : [];
  const ids: InstanceId[] = [];
  for (const item of items) {
    const spec = typeof item === 'number' ? { index: item } : typeof item === 'string' ? { instance: item } : objectOf(item) ?? {};
    const slot = slotFromSpec(action, spec, slots, find);
    if (isRefusal(slot)) return slot;
    if (slot) ids.push(slot.instance.id);
  }
  if (ids.length === 0) return refuse(action, 'Name the sections: sections: ["Chorus (1)", "the bridge"] (names, ids or indexes).', 'missing_sections');
  const order = new Map(slots.map((s) => [String(s.instance.id), s.index]));
  return [...new Set(ids)].sort((a, b) => (order.get(String(a)) ?? 0) - (order.get(String(b)) ?? 0));
}

/** Describe a copied clipboard (S-373: a beat-resolution region counts beats, not bars). */
function clipView(clip: ArrangementClipboard): Record<string, unknown> {
  if (clip.kind === 'sections') return { kind: 'sections', label: clip.label, sections: clip.items.length };
  return clip.v === 2
    ? { kind: 'region', label: clip.label, lengthBeats: clip.lengthBeats, lanes: clip.lanes.length }
    : { kind: 'region', label: clip.label, lengthBars: clip.lengthBars, lanes: clip.lanes.length };
}

const REGION_PROPS_TEXT = '{ instance (name, e.g. "the first chorus") | instanceId | index; track ("kick") | tracks (["kick", "bass"]) | trackId; fromBar / toBar — within the instance (default: all of it), or song bars when no instance is named; fromBeat? / toBeat? — start on a beat of fromBar, end after a beat of toBar (1-based, the meter\'s beat: eighths in 6/8; default whole bars) }';
const BEAT_TEXT = 'Beats (optional everywhere) are 1-based within the bar and count the meter\'s beat (quarter notes in 4/4, eighths in 6/8); a call with bars only works on whole bars.';

export const arrangement_copy: ToolDefinition = {
  name: 'arrangement_copy',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:clipboard'],
  cli: {
    command: 'arrangement copy',
    examples: [
      `sas run arrangement_copy -p 'region={"instance":"the first chorus","track":"kick"}'`,
      `sas run arrangement_copy -p 'run={"track":"kick","instance":"Verse (1)"}'`,
      `sas run arrangement_copy -p 'clip={"track":"kick","bar":9}'`,
      `sas run arrangement_copy -p 'region={"track":"kick","fromBar":9,"fromBeat":3,"toBar":10,"toBeat":2}'`,
      `sas run arrangement_copy -p 'sections=["Chorus (1)","the bridge"]'`,
    ],
  },
  description: `Copy part of a LOCAL arrangement to the clipboard — the editor's ⌘C, the SAME clipboard (paste it with arrangement_paste, or ⌘V in the editor, anywhere in the project's arrangement):
- region: ${REGION_PROPS_TEXT} — what those layers play there (bars on / off, phase, fades, gains, treatments);
- run: { track, instance? | bar?, beat? } — the whole continuous stretch a layer plays around a bar (or a beat of it) ("the 16-bar kick"; with an instance: its first sounding bar there);
- clip: { track, instance? | bar?, beat? } — the CLIP there: the run cut at clip boundaries (every section start, every split — a pasted or duplicated piece is its own clip), what a click selects in the editor;
- sections: [instance names / ids / indexes] — whole instances (their variants).
${BEAT_TEXT} A copy that starts or ends inside a bar (or of content that does) is a beat clipboard: it pastes beat for beat.
Example — "copy the kick in the first chorus to the second chorus": arrangement_copy {region: {instance: "the first chorus", track: "kick"}}, then arrangement_paste {at: {instance: "the second chorus"}}.
INPUTS: one of region / run / clip / sections.
OUTPUTS: { changes: { clipboard: { kind, label, lengthBars? (whole bars) | lengthBeats? (a beat clipboard), lanes?, sections? } } }. Nothing in the arrangement changes.`,
  inputSchema: {
    type: 'object',
    properties: {
      region: { type: 'object', description: 'Layers over bars: instance?, track / tracks / trackId, fromBar?, toBar?, fromBeat?, toBeat?' },
      run: { type: 'object', description: 'One layer\'s continuous stretch: track, instance? or bar? (beat?)' },
      clip: { type: 'object', description: 'One layer\'s clip (the run cut at section starts and splits): track, instance? or bar? (beat?)' },
      sections: { type: 'array', description: 'Instances (names, ids or indexes)' },
    },
    required: [],
  },
  outputSchema: { type: 'object', properties: { arrangementId: { type: 'string' }, clipboard: { type: 'object' } }, required: ['arrangementId'] },
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_copy';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    const got = await target(action, gate.project.id, params);
    if (!got.ok) return got.result;
    const t = got.t;
    const doc = t.ws.load();
    if (!doc) return noArrangement(action);
    const catalog = t.ws.catalog();
    const editing = await import('../services/arranger/arrangement-editing');
    const find: Finders = {
      instance: (name) => findInstanceBySelector(name, action, instanceCandidates(editing, doc, catalog)),
      layer: (name, home) => findCatalogLayerBySelector(name, action, layerOptions(catalog, home), layerOptions(catalog)),
    };
    const slots = timelineSlots(doc, catalog);
    let clip: ArrangementClipboard | null = null;
    if (params.sections !== undefined) {
      const ids = sectionsFromSpec(action, params.sections, slots, find);
      if (isRefusal(ids)) return ids.refused;
      clip = copySections(doc, catalog, ids);
    } else if (objectOf(params.run) || objectOf(params.clip)) {
      const kind = objectOf(params.clip) ? 'clip' : 'run';
      const piece = pieceFromSpec(action, kind, objectOf(params[kind]) as Record<string, unknown>, doc, catalog, slots, find);
      if (isRefusal(piece)) return piece.refused;
      clip = copyRegion(doc, catalog, piece.selection);
    } else if (objectOf(params.region)) {
      const region = regionFromSpec(action, objectOf(params.region) as Record<string, unknown>, slots, find);
      if (isRefusal(region)) return region.refused;
      clip = copyRegion(doc, catalog, region.selection);
    } else {
      return refuse(action, 'Say what to copy: region, run, clip or sections.', 'missing_selection').refused;
    }
    if (!clip) return refuse(action, 'That selection covers nothing (the layers are off there).', 'nothing_to_copy').refused;
    arrangementClipboard.set(t.projectId, clip, 'agent');
    return {
      success: true,
      action,
      message: `Copied ${clip.label}. Paste it with arrangement_paste.`,
      changes: { arrangementId: t.arrangementId, clipboard: clipView(clip) },
      events: [makeDomainEvent('arrangement:clipboard', { projectId: t.projectId, arrangementId: t.arrangementId, kind: clip.kind, label: clip.label })],
      nextSteps: [
        {
          description: 'Paste it',
          cli: `sas run arrangement_paste -p 'at={"instance":"<instance>"}'`,
          mcp: { tool: 'arrangement_paste', args: {} },
          priority: 'primary',
        },
      ],
    };
  },
};

export const arrangement_paste: ToolDefinition = {
  name: 'arrangement_paste',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: {
    command: 'arrangement paste',
    examples: [
      `sas run arrangement_paste -p 'at={"instance":"the second chorus"}'`,
      `sas run arrangement_paste -p 'at={"instance":"Verse (2)","bar":5}'`,
      `sas run arrangement_paste -p 'at={"bar":17,"beat":3}'`,
      'sas run arrangement_paste -p afterSection="Chorus (1)" -p linked=true',
    ],
  },
  description: `Paste the clipboard (arrangement_copy, or ⌘C / ⌘X in the editor) into a LOCAL arrangement — the editor's ⌘V, one undoable step:
- a REGION lands on its own layers from a bar: at { instance (name) | instanceId | index, bar? (within it, default 1), beat? }, or at { bar, beat? } (a song bar). It plays exactly what was copied, phase included; bars past the song's end are clipped (notes say so). A beat clipboard (copied with beats) lands on that beat, beat for beat; a whole-bar clipboard always lands on the bar line (notes say so). ${BEAT_TEXT}
- SECTIONS insert as new instances: afterSection (an instance name) or at { instance } (before it), else at the end; linked: true plays the copied variants (linked copies), otherwise independent copies.
INPUTS: at | afterSection; linked?.
OUTPUTS: { changes: { label, notes[], timeline, dropped } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      at: { type: 'object', description: 'Where: { instance, bar?, beat? } or { bar, beat? } (song bar; beat 1-based, the meter\'s beat)' },
      afterSection: { type: 'string', description: 'Sections: insert after this instance' },
      linked: { type: 'boolean', description: 'Sections: linked copies (they play the copied variants)' },
    },
    required: [],
  },
  outputSchema: commonOut({ notes: { type: 'array' } }),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_paste';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    const got = await target(action, gate.project.id, params);
    if (!got.ok) return got.result;
    const t = got.t;
    const clip = arrangementClipboard.get(t.projectId);
    if (!clip) return refuse(action, 'The clipboard is empty: copy something first (arrangement_copy, or ⌘C in the editor).', 'clipboard_empty').refused;
    const doc = t.ws.load();
    if (!doc) return noArrangement(action);
    const catalog = t.ws.catalog();
    const editing = await import('../services/arranger/arrangement-editing');
    const find: Finders = {
      instance: (name) => findInstanceBySelector(name, action, instanceCandidates(editing, doc, catalog)),
      layer: (name, home) => findCatalogLayerBySelector(name, action, layerOptions(catalog, home), layerOptions(catalog)),
    };
    const slots = timelineSlots(doc, catalog);
    const { v4: uuidv4 } = await import('uuid');
    const at = objectOf(params.at);
    if (clip.kind === 'region') {
      if (!at) return refuse(action, `The clipboard holds ${clip.label} (a region): say where it lands — at { instance, bar? } or at { bar }.`, 'missing_at').refused;
      const slot = slotFromSpec(action, at, slots, find);
      if (isRefusal(slot)) return slot.refused;
      const bar = slot ? slot.startBar + (typeof at.bar === 'number' ? at.bar : 1) - 1 : typeof at.bar === 'number' ? at.bar : null;
      if (bar === null) return refuse(action, 'at needs an instance or a song bar.', 'missing_at').refused;
      // S-373: a beat of that bar (a beat clipboard lands on it; a whole-bar one on the bar line).
      const atBeat = beatFromSpec(action, at.beat, 'at.beat', bar, slots);
      if (isRefusal(atBeat)) return atBeat.refused;
      const edit = pasteRegionOps(doc, catalog, clip, bar, { newId: () => uuidv4(), treatments: true, ...(atBeat !== undefined ? { atBeat } : {}) });
      if (edit.ops.length === 0) {
        return refuse(action, `Nothing pasted: ${edit.notes.join('; ') || 'those bars already play exactly that'}.`, 'no_change').refused;
      }
      return commit(action, t, edit.ops, edit.label, { notes: edit.notes, pasted: edit.selection });
    }
    // Sections: after an instance, at (before) an instance, or at the end.
    let index = slots.length;
    const after = selectorOf(params.afterSection);
    if (after) {
      const slot = slotFromSpec(action, { instance: after }, slots, find);
      if (isRefusal(slot)) return slot.refused;
      if (slot) index = slot.index + 1;
    } else if (at) {
      const slot = slotFromSpec(action, at, slots, find);
      if (isRefusal(slot)) return slot.refused;
      if (slot) index = slot.index;
    }
    const edit = pasteSectionOps(doc, clip, index, { linked: params.linked === true }, { instance: () => asInstanceId(uuidv4()), variant: () => asVariantId(uuidv4()) });
    if (edit.ops.length === 0) return refuse(action, `Nothing pasted: ${edit.notes.join('; ')}.`, 'no_change').refused;
    return commit(action, t, edit.ops, edit.label, { notes: edit.notes, created: edit.instanceIds.map(String) });
  },
};

export const arrangement_delete_region: ToolDefinition = {
  name: 'arrangement_delete_region',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: {
    // S-135: was 'clear' — confusable with 'remove' (now remove-section, which deletes an instance).
    command: 'arrangement silence',
    deprecatedCommands: ['arrangement clear'],
    examples: [
      'sas run arrangement_delete_region -p instance="Chorus (2)" -p track=kick',
      `sas run arrangement_delete_region -p 'tracks=["kick","bass"]' -p fromBar=9 -p toBar=16`,
      `sas run arrangement_delete_region -p 'clip={"track":"kick","bar":9}'`,
      'sas run arrangement_delete_region -p track=kick -p fromBar=9 -p fromBeat=3 -p toBar=9 -p toBeat=4',
    ],
  },
  description: `Silence layers over bars (or beats) in a LOCAL arrangement — the editor's Delete on a region, one undoable step: those bars / beats go off, the treatments of bars silenced whole are removed (a layer left silent in an instance loses its fades there too). Linked copies of an instance change too (notes say so). To remove whole instances use arrangement_delete_instance. ${BEAT_TEXT}
INPUTS: ${REGION_PROPS_TEXT.slice(2, -2)}; OR clip: { track, instance? | bar?, beat? } — the one clip there (a pasted or duplicated piece is its own clip; sections and splits cut clips).
OUTPUTS: { changes: { label, notes[], timeline, dropped } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      ...INSTANCE_PROPS,
      clip: { type: 'object', description: 'Or one clip: track, instance? or bar? (beat?)' },
      track: { type: 'string', description: 'The layer by name ("kick")' },
      tracks: { type: 'array', description: 'Or several layers' },
      trackId: { type: 'string', description: 'Or by id' },
      fromBar: { type: 'number', description: 'First bar (within the instance, else a song bar)' },
      toBar: { type: 'number', description: 'Last bar (inclusive)' },
      fromBeat: { type: 'number', description: 'Optional: start on this beat of fromBar (1-based, the meter\'s beat; default 1)' },
      toBeat: { type: 'number', description: 'Optional: end after this beat of toBar (default its last beat)' },
    },
    required: [],
  },
  outputSchema: commonOut({ notes: { type: 'array' } }),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_delete_region';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    const got = await target(action, gate.project.id, params);
    if (!got.ok) return got.result;
    const t = got.t;
    const doc = t.ws.load();
    if (!doc) return noArrangement(action);
    const catalog = t.ws.catalog();
    const editing = await import('../services/arranger/arrangement-editing');
    const find: Finders = {
      instance: (name) => findInstanceBySelector(name, action, instanceCandidates(editing, doc, catalog)),
      layer: (name, home) => findCatalogLayerBySelector(name, action, layerOptions(catalog, home), layerOptions(catalog)),
    };
    const slots = timelineSlots(doc, catalog);
    const clipSpec = objectOf(params.clip);
    const region = clipSpec ? pieceFromSpec(action, 'clip', clipSpec, doc, catalog, slots, find) : regionFromSpec(action, params, slots, find);
    if (isRefusal(region)) return region.refused;
    const edit = deleteRegionOps(doc, catalog, region.selection, { treatments: true });
    if (edit.ops.length === 0) return refuse(action, `Nothing to delete: ${edit.notes.join('; ') || 'those layers are already off there'}.`, 'no_change').refused;
    return commit(action, t, edit.ops, edit.label, { notes: edit.notes });
  },
};

export const arrangement_duplicate: ToolDefinition = {
  name: 'arrangement_duplicate',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: {
    // S-135: was 'dup' — confusable with 'duplicate' (now duplicate-section, an instance copy).
    command: 'arrangement duplicate-selection',
    deprecatedCommands: ['arrangement dup'],
    examples: [
      `sas run arrangement_duplicate -p 'sections=["Chorus (1)"]'`,
      `sas run arrangement_duplicate -p 'clip={"track":"kick","bar":9}'`,
      `sas run arrangement_duplicate -p 'region={"instance":"Verse (1)","track":"kick","fromBar":1,"toBar":4}'`,
      `sas run arrangement_duplicate -p 'region={"track":"kick","fromBar":9,"toBar":9,"toBeat":2}'`,
    ],
  },
  description: `Duplicate in a LOCAL arrangement — the editor's ⌘D, one undoable step (the clipboard is untouched):
- sections: [instance names / ids / indexes] — independent copies right after the last of them;
- region: ${REGION_PROPS_TEXT} — what those layers play there, again right after it (phase included; clipped at the song's end) — after its last beat when it ends inside a bar;
- clip: { track, instance? | bar?, beat? } — one layer's clip, again right after it (the copy is its own clip).
${BEAT_TEXT}
INPUTS: sections | region | clip.
OUTPUTS: { changes: { label, notes[], timeline, dropped } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      sections: { type: 'array', description: 'Instances (names, ids or indexes)' },
      region: { type: 'object', description: 'Layers over bars: instance?, track / tracks / trackId, fromBar?, toBar?, fromBeat?, toBeat?' },
      clip: { type: 'object', description: 'One layer\'s clip: track, instance? or bar? (beat?)' },
    },
    required: [],
  },
  outputSchema: commonOut({ notes: { type: 'array' } }),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_duplicate';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    const got = await target(action, gate.project.id, params);
    if (!got.ok) return got.result;
    const t = got.t;
    const doc = t.ws.load();
    if (!doc) return noArrangement(action);
    const catalog = t.ws.catalog();
    const editing = await import('../services/arranger/arrangement-editing');
    const find: Finders = {
      instance: (name) => findInstanceBySelector(name, action, instanceCandidates(editing, doc, catalog)),
      layer: (name, home) => findCatalogLayerBySelector(name, action, layerOptions(catalog, home), layerOptions(catalog)),
    };
    const slots = timelineSlots(doc, catalog);
    const { v4: uuidv4 } = await import('uuid');
    if (params.sections !== undefined) {
      const ids = sectionsFromSpec(action, params.sections, slots, find);
      if (isRefusal(ids)) return ids.refused;
      const clip = copySections(doc, catalog, ids);
      if (!clip) return refuse(action, 'Nothing to duplicate.', 'no_change').refused;
      const order = new Map(slots.map((s) => [String(s.instance.id), s.index]));
      const after = Math.max(...ids.map((id) => order.get(String(id)) ?? 0)) + 1;
      const edit = pasteSectionOps(doc, clip, after, { linked: false }, { instance: () => asInstanceId(uuidv4()), variant: () => asVariantId(uuidv4()) });
      return commit(action, t, edit.ops, edit.label.replace(/^Paste/, 'Duplicate'), { notes: edit.notes, created: edit.instanceIds.map(String) });
    }
    const clipSpec = objectOf(params.clip);
    const spec = objectOf(params.region);
    if (!spec && !clipSpec) return refuse(action, 'Say what to duplicate: sections, region or clip.', 'missing_selection').refused;
    const region = clipSpec ? pieceFromSpec(action, 'clip', clipSpec, doc, catalog, slots, find) : regionFromSpec(action, spec as Record<string, unknown>, slots, find);
    if (isRefusal(region)) return region.refused;
    const clip = copyRegion(doc, catalog, region.selection);
    if (!clip) return refuse(action, 'That region covers nothing (the layers are off there).', 'nothing_to_copy').refused;
    // Right after the copy: whole bars after its first bar (a whole-bar clipboard, as before), or the beat
    // line where it ends (S-373: a beat clipboard can end inside a bar), as the editor's ⌘D.
    let after: { bar: number; beat: number } | null;
    if (clip.v === 1) after = { bar: Math.min(...region.selection.spans.map((sp) => sp.fromBar)) + clip.lengthBars, beat: 1 };
    else after = afterSelection(region.selection, slots);
    if (!after) return refuse(action, 'Nothing duplicated: the selection ends at the end of the arrangement (clipped).', 'no_change').refused;
    const edit = pasteRegionOps(doc, catalog, clip, after.bar, { newId: () => uuidv4(), treatments: true, ...(clip.v === 2 ? { atBeat: after.beat } : {}) });
    if (edit.ops.length === 0) {
      return refuse(action, `Nothing duplicated: ${edit.notes.join('; ') || 'those bars already play exactly that'}.`, 'no_change').refused;
    }
    return commit(action, t, edit.ops, edit.label.replace(/^Paste/, 'Duplicate'), { notes: edit.notes, pasted: edit.selection });
  },
};

/** The arrangement, its catalog and the name finders a clip tool needs (`result`: refused). */
async function clipContext(
  action: string,
  projectId: string,
  params: Record<string, unknown>
): Promise<{ t: Target; doc: ArrangementDoc; catalog: SceneCatalog; slots: TimelineSlot[]; find: Finders } | { result: OperationResult }> {
  const got = await target(action, projectId, params);
  if (!got.ok) return { result: got.result };
  const t = got.t;
  const doc = t.ws.load();
  if (!doc) return { result: noArrangement(action) };
  const catalog = t.ws.catalog();
  const editing = await import('../services/arranger/arrangement-editing');
  const find: Finders = {
    instance: (name) => findInstanceBySelector(name, action, instanceCandidates(editing, doc, catalog)),
    layer: (name, home) => findCatalogLayerBySelector(name, action, layerOptions(catalog, home), layerOptions(catalog)),
  };
  return { t, doc, catalog, slots: timelineSlots(doc, catalog), find };
}

export const arrangement_split: ToolDefinition = {
  name: 'arrangement_split',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: {
    command: 'arrangement split',
    examples: [
      'sas run arrangement_split -p track=kick -p bar=9',
      'sas run arrangement_split -p instance="Chorus (2)" -p track=kick -p bar=5',
      `sas run arrangement_split -p 'tracks=["kick","bass"]' -p 'bars=[5,9]'`,
      'sas run arrangement_split -p track=kick -p bar=9 -p beat=3',
      `sas run arrangement_split -p track=kick -p 'bars=[5,{"bar":9,"beat":3}]'`,
    ],
  },
  description: `Split a layer's CLIP in a LOCAL arrangement — the editor's ⌘E: a clip boundary at a bar's downbeat (or, with beat, at that beat of the bar), so each side is its own clip (select, copy, delete it alone). No audio change. Section starts are always clip edges already; the point must be inside a clip (the layer plays it and the beat before). Linked copies of the section share it (notes say so). ${BEAT_TEXT}
INPUTS: track ("kick") | tracks | trackId; bar (a song bar, or within instance when one is named) and beat? | bars (numbers, or { bar, beat? }); instance? (name / instanceId / index).
OUTPUTS: { changes: { label, notes[], timeline } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      ...INSTANCE_PROPS,
      track: { type: 'string', description: 'The layer by name ("kick")' },
      tracks: { type: 'array', description: 'Or several layers' },
      trackId: { type: 'string', description: 'Or by id' },
      bar: { type: 'number', description: 'Where: a song bar, or within the named instance' },
      beat: { type: 'number', description: 'Optional: split at this beat of bar (1-based, the meter\'s beat) instead of its downbeat' },
      bars: { type: 'array', description: 'Or several points: bars, or { bar, beat? }' },
    },
    required: [],
  },
  outputSchema: commonOut({ notes: { type: 'array' } }),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_split';
    // Points: bars (numbers) or { bar, beat? }; `beat` goes with `bar` (S-373).
    const wholeBar = (b: unknown): b is number => typeof b === 'number' && Number.isInteger(b) && b >= 1;
    const raw: unknown[] = [...(Array.isArray(params.bars) ? params.bars : []), ...(params.bar !== undefined ? [{ bar: params.bar, beat: params.beat }] : [])];
    const points: Array<{ bar: number; beat: unknown }> = [];
    for (const item of raw) {
      const obj = objectOf(item);
      const bar = obj ? obj.bar : item;
      if (!wholeBar(bar)) return refuse(action, 'Say where to split: bar (or bars) — whole bars from 1.', 'missing_bar').refused;
      points.push({ bar, beat: obj ? obj.beat : undefined });
    }
    if (points.length === 0) return refuse(action, 'Say where to split: bar (or bars) — whole bars from 1.', 'missing_bar').refused;
    if (params.beat !== undefined && params.bar === undefined) return refuse(action, 'beat is a beat of bar: give bar too.', 'missing_bar').refused;
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    const ctx = await clipContext(action, gate.project.id, params);
    if ('result' in ctx) return ctx.result;
    const slot = slotFromSpec(action, params, ctx.slots, ctx.find);
    if (isRefusal(slot)) return slot.refused;
    const tracks = tracksFromSpec(action, params, slot, ctx.find);
    if (isRefusal(tracks)) return tracks.refused;
    const at: Array<{ bar: number; beat?: number }> = [];
    for (const point of points) {
      const bar = slot ? slot.startBar + point.bar - 1 : point.bar;
      const beat = beatFromSpec(action, point.beat, 'beat', bar, ctx.slots);
      if (isRefusal(beat)) return beat.refused;
      at.push(beat !== undefined ? { bar, beat } : { bar });
    }
    const edit = splitOps(ctx.doc, ctx.catalog, tracks.flatMap((trackId) => at.map((pt) => ({ trackId: asTrackId(trackId), ...pt }))));
    if (edit.ops.length === 0) return refuse(action, `Nothing split: ${edit.notes.join('; ') || 'pick a bar inside a clip'}.`, 'no_change').refused;
    return commit(action, ctx.t, edit.ops, edit.label, { notes: edit.notes });
  },
};

export const arrangement_join: ToolDefinition = {
  name: 'arrangement_join',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: {
    command: 'arrangement join',
    examples: [
      'sas run arrangement_join -p instance="Chorus (2)" -p track=kick',
      `sas run arrangement_join -p 'tracks=["kick","bass"]' -p fromBar=1 -p toBar=16`,
    ],
  },
  description: `Join CLIPS in a LOCAL arrangement — the editor's ⌘J: removes the splits inside a region (on a downbeat or a beat) so its clips become one. No audio change. Section starts always stay clip edges (the notes say so when the region crosses one). Linked copies share it. ${BEAT_TEXT}
INPUTS: ${REGION_PROPS_TEXT.slice(2, -2)}.
OUTPUTS: { changes: { label, notes[], timeline } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      ...INSTANCE_PROPS,
      track: { type: 'string', description: 'The layer by name ("kick")' },
      tracks: { type: 'array', description: 'Or several layers' },
      trackId: { type: 'string', description: 'Or by id' },
      fromBar: { type: 'number', description: 'First bar (within the instance, else a song bar)' },
      toBar: { type: 'number', description: 'Last bar (inclusive)' },
      fromBeat: { type: 'number', description: 'Optional: start on this beat of fromBar (1-based, the meter\'s beat; default 1)' },
      toBeat: { type: 'number', description: 'Optional: end after this beat of toBar (default its last beat)' },
    },
    required: [],
  },
  outputSchema: commonOut({ notes: { type: 'array' } }),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_join';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    const ctx = await clipContext(action, gate.project.id, params);
    if ('result' in ctx) return ctx.result;
    const region = regionFromSpec(action, params, ctx.slots, ctx.find);
    if (isRefusal(region)) return region.refused;
    const edit = joinOps(ctx.doc, ctx.catalog, region.selection);
    if (edit.ops.length === 0) return refuse(action, `Nothing joined: ${edit.notes.join('; ') || 'no clip boundaries inside'}.`, 'no_change').refused;
    return commit(action, ctx.t, edit.ops, edit.label, { notes: edit.notes });
  },
};

export const arrangement_trim_clip: ToolDefinition = {
  name: 'arrangement_trim_clip',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: {
    command: 'arrangement trim',
    examples: [
      'sas run arrangement_trim_clip -p track=kick -p bar=9 -p edge=end -p toBar=10',
      'sas run arrangement_trim_clip -p track=kick -p bar=9 -p edge=start -p toBar=9 -p toBeat=3',
      'sas run arrangement_trim_clip -p instance="Chorus (2)" -p track=bass -p edge=end -p toBar=4 -p toBeat=2',
    ],
  },
  description: `Trim or extend a layer's CLIP in a LOCAL arrangement — the editor's clip-edge drag (by the beat): move the clip's START or END edge to a bar line, or to a beat. Inward trims, outward extends; extending reveals more of the loop (never a stretch) and every bar it keeps plays exactly what it played. The edge stays inside the clip's section and stops at the neighbouring clip; the clip keeps at least 1 bar (1 beat when toBeat is given). One undoable step; linked copies of the section change with it (notes say so).
INPUTS: track ("kick") | trackId; the clip: bar (+ beat?) inside it — a song bar, or within instance when one is named (default: the layer's first sounding bar there); edge: "start" | "end"; toBar (song bar, or within the instance) and toBeat? (1-based, the meter's beat: eighths in 6/8). Without toBeat the edge lands on toBar's bar line (start) or after its last beat (end).
OUTPUTS: { changes: { label, notes[], span: { fromBar, toBar, fromBeat?, toBeat? } (the clip after the edit), timeline } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      ...INSTANCE_PROPS,
      track: { type: 'string', description: 'The layer by name ("kick")' },
      trackId: { type: 'string', description: 'Or by id' },
      bar: { type: 'number', description: 'A bar inside the clip (song bar, or within the named instance)' },
      beat: { type: 'number', description: 'Optional: a beat of that bar inside the clip' },
      edge: { type: 'string', enum: ['start', 'end'], description: 'Which edge moves' },
      toBar: { type: 'number', description: 'Where the edge goes (song bar, or within the named instance)' },
      toBeat: { type: 'number', description: 'Optional: by the beat — the start lands on this beat, the end after it' },
    },
    required: ['edge', 'toBar'],
  },
  outputSchema: commonOut({ notes: { type: 'array' }, span: { type: 'object' } }),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_trim_clip';
    if (params.edge !== 'start' && params.edge !== 'end') return refuse(action, 'edge is "start" or "end".', 'missing_edge').refused;
    const edge: 'start' | 'end' = params.edge;
    if (typeof params.toBar !== 'number' || !Number.isInteger(params.toBar) || params.toBar < 1) {
      return refuse(action, 'Say where the edge goes: toBar — a whole bar from 1 (and toBeat? for a beat).', 'missing_bar').refused;
    }
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    const ctx = await clipContext(action, gate.project.id, params);
    if ('result' in ctx) return ctx.result;
    const piece = pieceFromSpec(action, 'clip', params, ctx.doc, ctx.catalog, ctx.slots, ctx.find);
    if (isRefusal(piece)) return piece.refused;
    const clip = piece.selection.spans[0];
    // The clip as picked: the point it was named by (a clip can start inside a bar, S-373).
    const slot = slotFromSpec(action, params, ctx.slots, ctx.find);
    if (isRefusal(slot)) return slot.refused;
    const toBar = slot ? slot.startBar + params.toBar - 1 : params.toBar;
    const totalBars = ctx.slots.reduce((n, s) => n + s.lengthBars, 0);
    if (toBar > totalBars) return refuse(action, `toBar is past the end of the arrangement (${slot ? `${slot.label} has ${slot.lengthBars} bars` : `${totalBars} bars`}).`).refused;
    const toBeat = beatFromSpec(action, params.toBeat, 'toBeat', toBar, ctx.slots);
    if (isRefusal(toBeat)) return toBeat.refused;
    const edit = clipEdgeOps(ctx.doc, ctx.catalog, {
      trackId: clip.trackId,
      bar: clip.fromBar,
      ...(clip.fromBeat !== undefined ? { beat: clip.fromBeat } : {}),
      edge,
      toBar,
      ...(toBeat !== undefined ? { toBeat } : {}),
    });
    if (edit.ops.length === 0) return refuse(action, `Nothing trimmed: ${edit.notes.join('; ') || 'the edge is already there'}.`, 'no_change').refused;
    return commit(action, ctx.t, edit.ops, edit.label, { notes: edit.notes, ...(edit.span ? { span: edit.span } : {}) });
  },
};

/** One edge of arrangement_set_clip (S-381): `<edge>Beats` (0 / null = no fade) and `<edge>Curve` ('default' / null = equalPower). */
function clipFadeChange(action: string, params: Record<string, unknown>, edge: 'fadeIn' | 'fadeOut'): ClipFadeChange | undefined | Refusal {
  const beats = params[`${edge}Beats`];
  const curve = params[`${edge}Curve`];
  if (beats === undefined && curve === undefined) return undefined;
  const change: ClipFadeChange = {};
  if (beats !== undefined) {
    if (beats !== null && (typeof beats !== 'number' || !Number.isFinite(beats) || beats < 0)) {
      return refuse(action, `${edge}Beats is the fade's length in quarter notes: a number ≥ 0 (0 or null removes it).`, 'invalid_fade');
    }
    change.beats = beats === null || beats === 0 ? null : beats;
  }
  if (curve !== undefined) {
    if (curve === null || curve === 'default') change.curve = null;
    else if (typeof curve === 'string' && (FADE_CURVES as readonly string[]).includes(curve)) change.curve = curve as FadeCurve;
    else return refuse(action, `${edge}Curve is one of ${FADE_CURVES.join(', ')} ('default' = equalPower).`, 'invalid_curve');
  }
  return change;
}

export const arrangement_set_clip: ToolDefinition = {
  name: 'arrangement_set_clip',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: {
    command: 'arrangement clip',
    examples: [
      'sas run arrangement_set_clip -p track=kick -p bar=9 -p fadeOutBeats=4',
      'sas run arrangement_set_clip -p instance="Chorus (2)" -p track=pad -p fadeInBeats=8 -p fadeInCurve=sCurve',
      'sas run arrangement_set_clip -p track=bass -p bar=5 -p beat=3 -p gainDb=-6',
      'sas run arrangement_set_clip -p track=lead -p bar=13 -p fadeOutBeats=0 -p gainDb=0',
    ],
  },
  description: `Give ONE CLIP of a layer in a LOCAL arrangement its own fades and level — the editor's clip fade handles and clip gain: only that clip changes; every other clip of the layer (a pasted copy too) keeps exactly what it plays. A fade or level change at a split inside continuous audio makes the split a real edge (the loop carries on in phase). The first clip edit on a layer hands its variant-wide fades and gain (arrangement_set_layer's) to each of its clips as their own, in the same undoable step, so nothing else changes sound. One undoable step; linked copies of the section share their clips' settings (notes say so). For every clip of a layer at once use arrangement_set_layer; for a whole section, arrangement_fade_section. ${BEAT_TEXT}
INPUTS: track ("kick") | trackId; the clip: bar (+ beat?) inside it — a song bar, or within instance when one is named (default: the layer's first sounding bar there); then any of: fadeInBeats / fadeOutBeats (quarter notes; 0 or null removes), fadeInCurve / fadeOutCurve ('equalPower' (default) | 'linear' | 'exponential' | 'sCurve'; 'default' or null resets), gainDb (the clip's level, ±24 dB on top of the track fader; 0 or null = 0 dB).
OUTPUTS: { changes: { label, notes[], clip: { fromBar, toBar, fromBeat?, toBeat? } (the clip edited), timeline } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      ...INSTANCE_PROPS,
      track: { type: 'string', description: 'The layer by name ("kick")' },
      trackId: { type: 'string', description: 'Or by id' },
      bar: { type: 'number', description: 'A bar inside the clip (song bar, or within the named instance)' },
      beat: { type: 'number', description: 'Optional: a beat of that bar inside the clip' },
      fadeInBeats: { type: 'number', description: "The clip's fade-in in quarter notes (0 removes)" },
      fadeOutBeats: { type: 'number', description: "The clip's fade-out in quarter notes (0 removes)" },
      fadeInCurve: { type: 'string', enum: [...FADE_CURVES, 'default'], description: "The fade-in's shape ('default' = equalPower)" },
      fadeOutCurve: { type: 'string', enum: [...FADE_CURVES, 'default'], description: "The fade-out's shape ('default' = equalPower)" },
      gainDb: { type: 'number', description: "The clip's level, ±24 dB on top of the track fader (0 = unity)" },
    },
    required: [],
  },
  outputSchema: commonOut({ notes: { type: 'array' }, clip: { type: 'object' } }),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_set_clip';
    const fadeIn = clipFadeChange(action, params, 'fadeIn');
    if (isRefusal(fadeIn)) return fadeIn.refused;
    const fadeOut = clipFadeChange(action, params, 'fadeOut');
    if (isRefusal(fadeOut)) return fadeOut.refused;
    const gain = params.gainDb;
    if (gain !== undefined && gain !== null && (typeof gain !== 'number' || !Number.isFinite(gain) || gain < -24 || gain > 24)) {
      return refuse(action, "gainDb is the clip's level: a number from −24 to +24 dB (0 or null = unity).", 'invalid_gain').refused;
    }
    if (!fadeIn && !fadeOut && gain === undefined) {
      return refuse(action, 'Nothing to change: give fadeInBeats, fadeOutBeats, fadeInCurve, fadeOutCurve or gainDb.', 'nothing_to_change').refused;
    }
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    const ctx = await clipContext(action, gate.project.id, params);
    if ('result' in ctx) return ctx.result;
    const piece = pieceFromSpec(action, 'clip', params, ctx.doc, ctx.catalog, ctx.slots, ctx.find);
    if (isRefusal(piece)) return piece.refused;
    const clip = piece.selection.spans[0];
    const edit = clipEditOps(ctx.doc, ctx.catalog, [
      {
        trackId: clip.trackId,
        bar: clip.fromBar,
        ...(clip.fromBeat !== undefined ? { beat: clip.fromBeat } : {}),
        ...(fadeIn ? { fadeIn } : {}),
        ...(fadeOut ? { fadeOut } : {}),
        ...(gain !== undefined ? { gainDb: gain === 0 ? null : (gain as number | null) } : {}),
      },
    ]);
    const span = { fromBar: clip.fromBar, toBar: clip.toBar, ...(clip.fromBeat !== undefined ? { fromBeat: clip.fromBeat } : {}), ...(clip.toBeat !== undefined ? { toBeat: clip.toBeat } : {}) };
    if (edit.ops.length === 0) return refuse(action, `No change to the clip at ${piece.where}: ${edit.notes.join('; ') || 'it already plays like that'}.`, 'no_change').refused;
    return commit(action, ctx.t, edit.ops, edit.label, { notes: edit.notes, clip: span });
  },
};

async function step(action: 'arrangement_undo' | 'arrangement_redo', projectId: string, params: Record<string, unknown>): Promise<OperationResult> {
  const got = await target(action, projectId, params);
  if (!got.ok) return got.result;
  return legacyOnly(action);
}

/** S-199 "Undo these N": the latest batch from another device, reverted as a new edit. */
async function undoFromOtherDevice(action: 'arrangement_undo', projectId: string, params: Record<string, unknown>): Promise<OperationResult> {
  const got = await target(action, projectId, params);
  if (!got.ok) return got.result;
  return legacyOnly(action);
}

export const arrangement_undo: ToolDefinition = {
  name: 'arrangement_undo',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: { command: 'arrangement undo', examples: ['sas run arrangement_undo', 'sas run arrangement_undo -p fromOtherDevice=true'] },
  description: `Undo the last edit of a LOCAL arrangement (its own history — separate from the composition's undo). Undo is this desktop's own: changes synced in from another device (the phone, the web) are not undo steps, and undoing your edit never takes back a field another device changed later (it is kept; changes.keptRemote counts them).
fromOtherDevice:true = "Undo these N": revert the latest batch of changes that came from another device, as a new edit (itself undoable; fields changed since are kept).
INPUTS: fromOtherDevice (optional boolean).
OUTPUTS: { changes: { label, timeline, canUndo, canRedo, keptRemote? } }.`,
  inputSchema: { type: 'object', properties: { fromOtherDevice: { type: 'boolean', description: 'Revert the latest changes from another device instead' } }, required: [] },
  outputSchema: commonOut(),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_undo';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    if (params.fromOtherDevice === true) return undoFromOtherDevice(action, gate.project.id, params);
    return step(action, gate.project.id, params);
  },
};

export const arrangement_redo: ToolDefinition = {
  name: 'arrangement_redo',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: { command: 'arrangement redo', examples: ['sas run arrangement_redo'] },
  description: `Redo the last undone edit of a LOCAL arrangement.
INPUTS: none.
OUTPUTS: { changes: { label, timeline, canUndo, canRedo } }.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  outputSchema: commonOut(),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_redo';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    return step(action, gate.project.id, params);
  },
};


// ---------------------------------------------------------------------------
// S-167: row mute / solo (contract 0.8.0 trackStates)
// ---------------------------------------------------------------------------

const ROW_PROPS = {
  trackId: { type: 'string', description: 'The row (track id)' },
  track: { type: 'string', description: 'Or the row by name ("kick", "the pad")' },
  scene: { type: 'string', description: "Narrows a named track to one scene's rows" },
};

/** The row a call names (trackId, or track by name + optional scene), or its refusal. */
function resolveRow(
  action: string,
  params: Record<string, unknown>,
  catalog: SceneCatalog
): { ok: true; trackId: string; name: string } | { ok: false; refused: OperationResult } {
  if (typeof params.trackId === 'string' && params.trackId) {
    const t = catalog.tracks.find((x) => String(x.id) === params.trackId);
    if (!t) {
      const remediation = mkRemediation('track_not_found', { reason: `No row with track id ${String(params.trackId)}.`, cli: GET_STEP.cli, mcp: GET_STEP.mcp });
      return { ok: false, refused: { success: false, action, message: remediation.reason, error: 'unknown_track', remediation } };
    }
    return { ok: true, trackId: String(t.id), name: t.name ?? String(t.id) };
  }
  const named = selectorOf(params.track ?? params.trackName);
  if (!named) {
    const remediation = mkRemediation('unsupported_value', { reason: 'Name the row: trackId, or track (its name, e.g. "kick").', cli: GET_STEP.cli, mcp: GET_STEP.mcp });
    return { ok: false, refused: { success: false, action, message: remediation.reason, error: 'missing_track', remediation } };
  }
  const sceneSel = selectorOf(params.scene ?? params.sceneName);
  const scene = sceneSel ? findCatalogSceneBySelector(sceneSel, action, sceneOptions(catalog)) : null;
  if (scene && !scene.ok) return { ok: false, refused: scene.errorResult };
  const layer = findCatalogLayerBySelector(named, action, layerOptions(catalog, scene ? scene.sceneId : null));
  if (!layer.ok) return { ok: false, refused: layer.errorResult };
  return { ok: true, trackId: layer.trackId, name: layer.trackName };
}

/** A row already in the asked state: say so, apply nothing (no do-nothing undo step). */
function rowUnchanged(action: string, name: string, state: string, extra: Record<string, unknown>): OperationResult {
  return { success: true, action, message: `${name} is already ${state}.`, changes: { ...extra, unchanged: true }, nextSteps: [GET_STEP] };
}

export const arrangement_set_track_mute: ToolDefinition = {
  name: 'arrangement_set_track_mute',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: {
    command: 'arrangement mute',
    examples: ['sas run arrangement_set_track_mute -p track=kick -p muted=true', 'sas run arrangement_set_track_mute -p trackId=<track> -p muted=false'],
  },
  description: `Mute or unmute one ROW (track) of the LOCAL arrangement, everywhere it plays — the arranger's own M button. Live (no re-render), saved with the arrangement, undoable; playback and export follow what you hear. Mute / solo are per view: the arranger's own M / S alone decide what plays and exports here; muting or soloing in Compose doesn't touch the arrangement.
INPUTS: trackId, or track by name ("kick"), optionally scene ("Verse"); muted (true / false).
OUTPUTS: { changes: { trackId, muted, timeline, dropped } }.`,
  inputSchema: {
    type: 'object',
    properties: { ...ROW_PROPS, muted: { type: 'boolean', description: 'true = mute, false = unmute' } },
    required: ['muted'],
  },
  outputSchema: commonOut({ trackId: { type: 'string' }, muted: { type: 'boolean' } }),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_set_track_mute';
    if (typeof params.muted !== 'boolean') {
      const remediation = mkRemediation('unsupported_value', { reason: 'muted must be true or false.' });
      return { success: false, action, message: remediation.reason, error: 'invalid_muted', remediation };
    }
    const muted = params.muted;
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    let row: { trackId: string; name: string } | null = null;
    const result = await withDoc(action, gate.project.id, params, ({ doc, catalog }) => {
      const r = resolveRow(action, params, catalog);
      if (!r.ok) return { refused: r.refused };
      // (an early answer through the refusal channel: nothing to apply)
      if ((doc.trackStates?.[r.trackId as keyof typeof doc.trackStates]?.muted === true) === muted) {
        return { refused: rowUnchanged(action, r.name, muted ? 'muted' : 'unmuted', { trackId: r.trackId, muted }) };
      }
      row = r;
      return { ok: true, ops: [{ op: 'set_track_mute', trackId: r.trackId, muted } as Op], label: `${muted ? 'Mute' : 'Unmute'} ${r.name}` };
    });
    if (result.success && row) result.changes = { ...(result.changes ?? {}), trackId: (row as { trackId: string }).trackId, muted };
    return result;
  },
};

export const arrangement_set_track_solo: ToolDefinition = {
  name: 'arrangement_set_track_solo',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: {
    command: 'arrangement solo',
    examples: ['sas run arrangement_set_track_solo -p track=bass -p soloed=true', 'sas run arrangement_set_track_solo -p track=bass -p soloed=true -p alone=true'],
  },
  description: `Solo or unsolo one ROW (track) of the LOCAL arrangement — the arranger's own S button. While any row is soloed only soloed rows sound (a muted row stays silent: mute wins). Live, saved with the arrangement, undoable; playback and export follow what you hear. Per view: soloing or muting in Compose doesn't touch the arrangement. alone=true unsolos every other row first.
INPUTS: trackId, or track by name ("bass"), optionally scene; soloed (true / false); alone (optional, true = solo this row only).
OUTPUTS: { changes: { trackId, soloed, timeline, dropped } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      ...ROW_PROPS,
      soloed: { type: 'boolean', description: 'true = solo, false = unsolo' },
      alone: { type: 'boolean', description: 'true = unsolo every other row first' },
    },
    required: ['soloed'],
  },
  outputSchema: commonOut({ trackId: { type: 'string' }, soloed: { type: 'boolean' } }),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_set_track_solo';
    if (typeof params.soloed !== 'boolean') {
      const remediation = mkRemediation('unsupported_value', { reason: 'soloed must be true or false.' });
      return { success: false, action, message: remediation.reason, error: 'invalid_soloed', remediation };
    }
    const soloed = params.soloed;
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    let rowId: string | null = null;
    const result = await withDoc(action, gate.project.id, params, ({ doc, catalog }) => {
      const r = resolveRow(action, params, catalog);
      if (!r.ok) return { refused: r.refused };
      const others: Op[] =
        soloed && params.alone === true
          ? Object.entries(doc.trackStates ?? {})
              .filter(([id, st]) => id !== r.trackId && st?.soloed)
              .map(([id]) => ({ op: 'set_track_solo', trackId: id, soloed: false }) as Op)
          : [];
      const already = (doc.trackStates?.[r.trackId as keyof typeof doc.trackStates]?.soloed === true) === soloed;
      if (already && others.length === 0) {
        // (an early answer through the refusal channel: nothing to apply)
        return { refused: rowUnchanged(action, r.name, soloed ? 'soloed' : 'unsoloed', { trackId: r.trackId, soloed }) };
      }
      rowId = r.trackId;
      return { ok: true, ops: [...others, ...(already ? [] : [{ op: 'set_track_solo', trackId: r.trackId, soloed } as Op])], label: `${soloed ? 'Solo' : 'Unsolo'} ${r.name}${others.length > 0 ? ' alone' : ''}` };
    });
    if (result.success && rowId) result.changes = { ...(result.changes ?? {}), trackId: rowId, soloed };
    return result;
  },
};

/**
 * S-181 (D-076): "Restore <track>" — every lane of one row back to what a fresh seed gives it (its
 * deletions, clips, gain, fades, envelope, treatments and phase cleared; its stem plays again
 * wherever its home scene does). The contract's restoreTrackOps: one batch, one undo step. Mute /
 * solo and sections are untouched.
 */
export const arrangement_restore_track: ToolDefinition = {
  name: 'arrangement_restore_track',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: {
    command: 'arrangement restore-track',
    examples: ['sas run arrangement_restore_track -p track=kick', 'sas run arrangement_restore_track -p trackId=<track>'],
  },
  description: `Restore one ROW (track) of the LOCAL arrangement to its default — every edit to that row everywhere (layer deletions, clips/splits, gain, fades, gain envelope, treatments, phase) is cleared, so its stem plays again wherever its home scene plays. One undoable step ("Restore <name>"). Leaves mute / solo and the sections alone. A row already at its default changes nothing.
INPUTS: trackId, or track by name ("kick"), optionally scene ("Verse").
OUTPUTS: { changes: { trackId, timeline, dropped } }.`,
  inputSchema: { type: 'object', properties: { ...ROW_PROPS }, required: [] },
  outputSchema: commonOut({ trackId: { type: 'string' } }),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_restore_track';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    const { restoreTrackOps } = await import('@signalsandsorcery/arranger-contract');
    let rowId: string | null = null;
    const result = await withDoc(action, gate.project.id, params, ({ doc, catalog }) => {
      const r = resolveRow(action, params, catalog);
      if (!r.ok) return { refused: r.refused };
      const ops = restoreTrackOps(doc, catalog, r.trackId as never);
      // (an early answer through the refusal channel: nothing to apply, no do-nothing undo step)
      if (ops.length === 0) return { refused: rowUnchanged(action, r.name, 'at its default', { trackId: r.trackId }) };
      rowId = r.trackId;
      return { ok: true, ops, label: `Restore ${r.name}` };
    });
    if (result.success && rowId) result.changes = { ...(result.changes ?? {}), trackId: rowId };
    return result;
  },
};

// ---------------------------------------------------------------------------
// S-318 / S-320 (lyrics per verse): takes in order, or one section's take pinned
// ---------------------------------------------------------------------------

/** take=N (1-based) | 'auto' | absent; anything else → 'invalid'. */
function takeParam(value: unknown): number | 'auto' | undefined | 'invalid' {
  if (value === undefined || value === null || value === '') return undefined;
  if (value === 'auto') return 'auto';
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
  return Number.isInteger(n) && n >= 1 ? n : 'invalid';
}

export const arrangement_assign_takes: ToolDefinition = {
  name: 'arrangement_assign_takes',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: {
    command: 'arrangement assign-takes',
    examples: [
      'sas run arrangement_assign_takes',
      'sas run arrangement_assign_takes -p instance="Verse (3)" -p take=1',
      'sas run arrangement_assign_takes -p instance="Verse (3)" -p take=auto',
      'sas run arrangement_assign_takes -p scene=verse -p apply=false',
    ],
  },
  description: `Which TAKE each section sings, in a LOCAL arrangement. A scene's takes are an alternatives group — e.g. one Synth V vocal take per stanza of the lyrics; drum fills grouped as alternatives work the same way. Takes play by themselves: the k-th instance of the scene (timeline order) plays take k, wrapping when there are more instances than takes, so verse 1, 2 and 3 sing their own words with no call at all — and moving sections re-numbers them. This tool changes that order: with a section and take=N it PINS that section to take N (the pin stays when sections move); take=auto unpins it; with no section it puts every take of the scope back in order (clears every pin). It also drops dead pins (of a group that no longer has 2+ takes). One undo step; running it again changes nothing.
WHEN TO USE: "verse 3 should sing the first verse's words again" (instance, take=1); "back to the normal order" (no section). NOT needed after singing, adding or reordering sections — takes follow by themselves. arrangement_get shows each section's take.
INPUTS: scene (optional); track (optional: a layer of one takes group, when a scene has several — e.g. the vocals, not the drum fills); ${INSTANCE_INPUT} (optional: one section); take (with a section: 1…N, or "auto"); apply (default true; false = preview).
OUTPUTS: { changes: { status: applied | already-assigned | planned | nothing-to-assign, pruned, assignments: [{ sceneId, sceneName, groupId, takes, instances: [{ instanceId, label, ordinal, take, picked, changed }] }], applied, dropped, timeline } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      scene: { type: 'string', description: 'The scene (name or id); default: every arranged scene with takes, or the section\'s scene' },
      track: { type: 'string', description: 'A layer of the takes group (name or id), when the scene has several groups' },
      ...INSTANCE_PROPS,
      take: { type: ['integer', 'string'], description: 'With a section: the take to pin (1…N), or "auto" (back to its position\'s take)' },
      apply: { type: 'boolean', description: 'false = preview only (default true)' },
    },
    required: [],
  },
  outputSchema: commonOut({ status: { type: 'string' }, pruned: { type: 'number' }, assignments: { type: 'array' } }),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_assign_takes';
    const take = takeParam(params.take);
    if (take === 'invalid') {
      const remediation = mkRemediation('unsupported_value', { reason: 'take must be a take number (1, 2, …) or "auto".' });
      return { success: false, action, message: remediation.reason, error: 'invalid_take', remediation };
    }
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    const projectId = gate.project.id;
    const got = await target(action, projectId, params);
    if (!got.ok) return got.result;
    const t = got.t;
    const catalog = t.ws.catalog();
    const doc = t.ws.load();
    const editing = await import('../services/arranger/arrangement-editing');

    let sceneId: string | undefined;
    const sceneSelector = selectorOf(params.scene);
    if (sceneSelector) {
      const scene = findCatalogSceneBySelector(sceneSelector, action, sceneOptions(catalog));
      if (!scene.ok) return scene.errorResult;
      sceneId = scene.sceneId;
    }
    let instanceId: string | undefined;
    const instanceSelector = selectorOf(params.instance);
    if (instanceSelector && doc) {
      const found = findInstanceBySelector(instanceSelector, action, instanceCandidates(editing, doc, catalog));
      if (!found.ok) return found.errorResult;
      instanceId = found.instanceId;
    } else if ((typeof params.instanceId === 'string' && params.instanceId) || typeof params.index === 'number') {
      const inst = doc ? editing.resolveInstance(doc, catalog, instanceRef(params)) : null;
      if (!inst || 'ok' in inst) return editFailure(action, inst ?? { ok: false, code: 'unknown_instance', message: 'The arrangement has no instances yet.' });
      instanceId = String(inst.id);
    }
    if (typeof take === 'number' && !instanceId) {
      const remediation = mkRemediation('unsupported_value', {
        reason: 'Name the section to pin a take for: instance (e.g. "Verse (3)"), instanceId or index.',
        cli: GET_STEP.cli,
        mcp: GET_STEP.mcp,
      });
      return { success: false, action, message: remediation.reason, error: 'missing_instance', remediation };
    }
    let groupId: string | null | undefined;
    const trackSelector = selectorOf(params.track);
    if (trackSelector) {
      const layer = findCatalogLayerBySelector(trackSelector, action, layerOptions(catalog, sceneId ?? null));
      if (!layer.ok) return layer.errorResult;
      sceneId = sceneId ?? layer.sceneId;
      // A layer that is not a take: no live group in scope — only dead pins are dropped.
      groupId = catalog.tracks.find((c) => String(c.id) === layer.trackId)?.altGroupId ?? null;
      if (groupId === null && typeof take === 'number') {
        const remediation = mkRemediation('unsupported_value', {
          reason: `"${layer.trackName}" is not one of a group of takes.`,
          fix: 'Name a layer of a takes group, or leave track out.',
        });
        return { success: false, action, message: remediation.reason, error: 'not_a_take', remediation };
      }
    }

    if (!doc) return noArrangement(action);
    const { planAssignTakes, plannedStatus } = await import('../../shared/arrangement/assign-takes');
    const plan = planAssignTakes(doc, catalog, { sceneId, groupId, instanceId, take });
    if (!plan.ok) {
      const remediation = mkRemediation('unsupported_value', { reason: plan.message, cli: GET_STEP.cli, mcp: GET_STEP.mcp });
      return { success: false, action, message: remediation.reason, error: plan.error, remediation };
    }
    const planned = { summary: plan.summary, pruned: plan.pruned, assignments: plan.groups };
    if (params.apply === false || plan.ops.length === 0) {
      return {
        success: true,
        action,
        message: plan.summary,
        // Nothing was edited: the label says so.
        events: edited(t, null),
        changes: { arrangementId: t.arrangementId, status: plannedStatus(plan), applied: 0, dropped: [], ...planned },
      };
    }
    const result = await commit(action, t, plan.ops, plan.label, { status: 'applied', ...planned });
    return result.success ? { ...result, message: `${result.message} ${plan.summary}` } : result;
  },
};

export const arrangement_move_row: ToolDefinition = {
  name: 'arrangement_move_row',
  scope: 'project',
  deferLoading: true,
  emits: ['arrangement:edited'],
  cli: {
    command: 'arrangement move-row',
    examples: ['sas run arrangement_move_row -p track=kick -p toIndex=0', 'sas run arrangement_move_row -p scene=Chorus -p toIndex=0'],
  },
  description: `Move a ROW (track) of the LOCAL arrangement within its scene's group, or a scene's whole group of rows: the editor's Move up / Move down. Only the order on screen changes, never the sound. Undoable.
INPUTS: trackId, or track by name ("kick"), optionally scene; OR scene alone, for its group; toIndex (0 = the top).
OUTPUTS: { changes: { timeline } }.`,
  inputSchema: {
    type: 'object',
    properties: { ...ROW_PROPS, toIndex: { type: 'number', description: '0 = the top' } },
    required: ['toIndex'],
  },
  outputSchema: commonOut(),
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_move_row';
    const gate = await requireProjectAsync(action);
    if (!gate.ok) return gate.errorResult;
    return withDoc(action, gate.project.id, params, ({ doc, catalog, editing }) => {
      const scene = selectorOf(params.scene ?? params.sceneName);
      if (scene && !params.trackId && !selectorOf(params.track ?? params.trackName)) {
        const group = findCatalogSceneBySelector(scene, action, sceneOptions(catalog));
        return group.ok ? editing.moveRow(doc, catalog, { sceneId: group.sceneId }, Number(params.toIndex)) : { refused: group.errorResult };
      }
      const row = resolveRow(action, params, catalog);
      return row.ok ? editing.moveRow(doc, catalog, { trackId: row.trackId }, Number(params.toIndex)) : { refused: row.refused };
    });
  },
};

export const arrangementEditTools: ToolDefinition[] = [
  arrangement_get,
  arrangement_set_track_mute,
  arrangement_set_track_solo,
  arrangement_restore_track,
  arrangement_move_row,
  arrangement_insert_instance,
  arrangement_move_instance,
  arrangement_duplicate_instance,
  arrangement_delete_instance,
  arrangement_resize_instance,
  arrangement_set_instance,
  arrangement_set_layer,
  arrangement_assign_takes,
  arrangement_fade_section,
  arrangement_place_treatment,
  arrangement_remove_treatment,
  arrangement_copy,
  arrangement_paste,
  arrangement_delete_region,
  arrangement_duplicate,
  arrangement_split,
  arrangement_join,
  arrangement_trim_clip,
  arrangement_set_clip,
  arrangement_set_pickup,
  arrangement_undo,
  arrangement_redo,
];
