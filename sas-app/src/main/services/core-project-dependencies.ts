/**
 * S-871 P4b (D-499 headless): `project_dependencies` on a project of the engine core, built from the DOCUMENT (never
 * the music DB, which holds no truth for it).
 *
 * The document's real fields (sas-engine-core `l2-package` 30bb10ce `crates/model/src/types.rs` `slot_value`; the
 * app's parse in core-document.ts, where a slot's keys other than `type` / `id` / `enabled` are its `fields`):
 *   - an `external` slot: `fields.format` (`"vst3"` | `"au"`), `fields.identifier` (the scan id the core loads: a VST3
 *     class id, or a converted track's plugin identifier, at most 1 KiB) and `fields.stateRef`
 *     (`"plugin-state/<sha>.<ext>"` or null: the plugin's saved state, an embedded patch);
 *   - a `sampler` slot: `fields.zones[].sample` (`"audio/<sha>.<ext>"`);
 *   - a track's `audioClips[].source` (`"audio/<sha>.<ext>"`);
 *   - the app's own track meta: `meta['app.plugins']` (what the app loaded into each slot: `{pluginId, name, kind}`,
 *     core-plugin-hosting.ts `corePluginRecords`), `meta['app.owner']` (the panel that owns the track, S-497) and
 *     `meta['app.sample']` (a sample track's library sample, S-577);
 *   - the project's data value `sas-app/projectSamples` (core-project-samples.ts): the imported samples whose blobs the
 *     project keeps.
 * The machine's side (is each plugin installed here?) joins the plugin scan, as the legacy tool does; the manifest's
 * `audio` table says which audio blobs live outside the package (`external`: on this machine only).
 *
 * Pure: the document and the gathered machine facts in, the inventory out (the handler gathers them, bounded).
 */

import { META_REGISTRY } from './core-meta';
import { coreTracks, type CoreDocument, type CoreSlot, type CoreTrack } from './core-document';
import { corePluginRecords, isDefaultSimulacrum, SIMULACRUM_IDENTIFIER, type CorePluginRecord } from './core-plugin-hosting';
import type { CoreProjectSample } from './core-project-samples';

/** What the plugin scan knows of one slot identifier (`pluginScanCache.getByClassId`, or the id itself listed). */
export interface ScanHit {
  pluginId: string;
  name: string;
  instrument: boolean;
  version?: string;
}

/** The machine facts the handler gathered; `scan: null` when the scan could not be read in time. */
export interface CoreDependencyInputs {
  scan: {
    /** Per distinct slot identifier (and recorded pluginId): its scan entry, or undefined when the scan lacks it. */
    hits: ReadonlyMap<string, ScanHit | undefined>;
    blacklistedBasenames: ReadonlySet<string>;
    /** Lower-cased display name -> why it cannot run here. */
    incompatibleByName: ReadonlyMap<string, string>;
  } | null;
  projectSamples: readonly CoreProjectSample[];
  /** The manifest's `audio` table (sha -> mode), or null when it could not be read. */
  manifestAudio: ReadonlyMap<string, 'embedded' | 'external'> | null;
  /** Panel (S&S plugin) manifests this app has registered, by plugin id. */
  panels: ReadonlyMap<string, { displayName: string; version: string; sourceUrl: string | null }>;
}

export type Availability = 'installed' | 'not_installed' | 'blacklisted' | 'incompatible' | 'unknown';

export interface CoreThirdPartyDep {
  /** The scan's pluginId when known, else the app's record's, else the slot identifier. */
  pluginId: string;
  name: string;
  format: string;
  /** The document's `fields.identifier` (the id the core loads). */
  identifier: string;
  kind: 'instrument' | 'fx';
  trackCount: number;
  slotCount: number;
  hasEmbeddedPatch: boolean;
  patchType: null;
  version: string | null;
  installed: boolean;
  availability: Availability;
  /** Where the name came from: the app's record of the load, the scan, or only the identifier. */
  identity: 'record' | 'scan' | 'identifier';
}

export interface CoreAudioBlobDep {
  source: string;
  clips: number;
  samplerZones: number;
  projectSample: boolean;
  /** The manifest's mode; `unlisted` when the saved manifest does not list it (not saved yet, or unreadable). */
  mode: 'embedded' | 'external' | 'unlisted';
}

export interface CoreDependencyInventory {
  thirdPartyInstruments: CoreThirdPartyDep[];
  thirdPartyEffects: CoreThirdPartyDep[];
  generatorPlugins: Array<{ pluginId: string; displayName: string; version: string; sourceUrl: string | null; trackCount: number }>;
  /** Sample tracks (a track with audio clips or a library sample record), the legacy count's meaning. */
  sampleCount: number;
  /** Instruments and effects that are not available on this machine (unknown availability is not counted). */
  missingCount: number;
  audio: { blobs: CoreAudioBlobDep[]; clipCount: number; samplerZoneCount: number; externalCount: number };
  projectSamples: { count: number; unused: number; items: Array<{ id: string; filename: string; source: string; inUse: boolean }> };
  embeddedStates: number;
  scanAvailable: boolean;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function formatOf(slot: CoreSlot): string {
  const f = str(slot.fields.format).toLowerCase();
  return f === 'au' ? 'AudioUnit' : f === 'vst3' ? 'VST3' : f || 'unknown';
}

/**
 * The plugin name a converted track's plugin identifier carries (`createIdentifierString`: `<format>-<name>-<file hash>-
 * <uid>`, the name may hold '-'; resolver-source.ts `defaultSlotName` reads it the same way), else null (a bare class id
 * names nothing).
 */
function convertedPluginDisplayName(identifier: string): string | null {
  const parts = identifier.split('-');
  return parts.length >= 4 ? parts.slice(1, -2).join('-') || null : null;
}

/** `audio/<sha>.<ext>` -> sha, else null. */
export function audioSha(source: string): string | null {
  const m = /^audio\/([0-9a-f]{64})\.[^/]+$/u.exec(source);
  return m ? (m[1] as string) : null;
}

interface Use {
  slot: CoreSlot;
  track: CoreTrack | null;
  position: number;
  record: CorePluginRecord | undefined;
}

function externalUses(doc: CoreDocument): Use[] {
  const out: Use[] = [];
  for (const { track } of coreTracks(doc.project)) {
    const records = corePluginRecords(track);
    track.chain.forEach((slot, position) => {
      if (slot.type === 'external') out.push({ slot, track, position, record: records.get(slot.id) });
    });
  }
  for (const d of doc.project.decks) {
    for (const s of d.scenes) {
      for (const b of s.buses) {
        b.chain.forEach((slot, position) => {
          if (slot.type === 'external') out.push({ slot, track: null, position, record: undefined });
        });
      }
    }
  }
  return out;
}

export function buildCoreDependencyInventory(doc: CoreDocument, inputs: CoreDependencyInputs): CoreDependencyInventory {
  const scan = inputs.scan;
  const deps = new Map<string, CoreThirdPartyDep & { tracks: Set<string> }>();
  let embeddedStates = 0;
  for (const u of externalUses(doc)) {
    const identifier = str(u.slot.fields.identifier);
    const hit = scan ? (scan.hits.get(identifier) ?? (u.record ? scan.hits.get(u.record.pluginId) : undefined)) : undefined;
    const pluginId = hit?.pluginId ?? u.record?.pluginId ?? identifier;
    const name = u.record?.name ?? hit?.name ?? convertedPluginDisplayName(identifier) ?? identifier;
    if (identifier === SIMULACRUM_IDENTIFIER || isDefaultSimulacrum({ pluginId, name })) continue;
    // The app's record decides (it loaded the slot); else the scan; else the C++ app's structural rule: an instrument
    // is the first plugin of a track's chain, a bus never hosts one.
    const kind: 'instrument' | 'fx' = u.record?.kind ?? (hit ? (hit.instrument ? 'instrument' : 'fx') : u.track && u.position === 0 ? 'instrument' : 'fx');
    const hasState = typeof u.slot.fields.stateRef === 'string' && u.slot.fields.stateRef.length > 0;
    if (hasState) embeddedStates++;
    const key = `${kind}\u0000${pluginId.toLowerCase()}`;
    let dep = deps.get(key);
    if (!dep) {
      const installed = hit !== undefined;
      const incompatible = !installed && scan !== null && scan.incompatibleByName.has(name.toLowerCase());
      const blacklisted = !installed && !incompatible && scan !== null && scan.blacklistedBasenames.has(name.toLowerCase());
      dep = {
        pluginId,
        name,
        format: formatOf(u.slot),
        identifier,
        kind,
        trackCount: 0,
        slotCount: 0,
        hasEmbeddedPatch: false,
        patchType: null,
        version: hit?.version ? hit.version : null,
        installed: scan === null ? false : installed,
        availability: scan === null ? 'unknown' : installed ? 'installed' : incompatible ? 'incompatible' : blacklisted ? 'blacklisted' : 'not_installed',
        identity: u.record ? 'record' : hit ? 'scan' : 'identifier',
        tracks: new Set<string>(),
      };
      deps.set(key, dep);
    }
    dep.slotCount++;
    if (u.track) dep.tracks.add(u.track.id);
    if (hasState) dep.hasEmbeddedPatch = true;
  }
  const finished = [...deps.values()]
    .map(({ tracks, ...d }) => ({ ...d, trackCount: tracks.size }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.pluginId.localeCompare(b.pluginId));

  // Panels: the owner of each track (meta['app.owner']).
  const owners = new Map<string, number>();
  let sampleCount = 0;
  const blobs = new Map<string, CoreAudioBlobDep>();
  const blob = (source: string): CoreAudioBlobDep => {
    let b = blobs.get(source);
    if (!b) {
      b = { source, clips: 0, samplerZones: 0, projectSample: false, mode: 'unlisted' };
      blobs.set(source, b);
    }
    return b;
  };
  let clipCount = 0;
  let samplerZoneCount = 0;
  for (const { track } of coreTracks(doc.project)) {
    const owner = track.meta[META_REGISTRY.track.owner];
    if (typeof owner === 'string' && owner !== '') owners.set(owner, (owners.get(owner) ?? 0) + 1);
    if (track.audioClips.length > 0 || track.meta[META_REGISTRY.track.sample] !== undefined) sampleCount++;
    for (const c of track.audioClips) {
      clipCount++;
      blob(c.source).clips++;
    }
    for (const slot of track.chain) {
      if (slot.type !== 'sampler' || !Array.isArray(slot.fields.zones)) continue;
      for (const z of slot.fields.zones as unknown[]) {
        const sample = typeof z === 'object' && z !== null ? str((z as Record<string, unknown>).sample) : '';
        if (sample === '') continue;
        samplerZoneCount++;
        blob(sample).samplerZones++;
      }
    }
  }
  const items = inputs.projectSamples.map((s) => {
    const used = blobs.get(s.source);
    const inUse = used !== undefined && (used.clips > 0 || used.samplerZones > 0);
    blob(s.source).projectSample = true;
    return { id: s.id, filename: s.filename, source: s.source, inUse };
  });
  for (const b of blobs.values()) {
    const sha = audioSha(b.source);
    const mode = sha && inputs.manifestAudio ? inputs.manifestAudio.get(sha) : undefined;
    b.mode = mode ?? 'unlisted';
  }
  const blobList = [...blobs.values()].sort((a, b) => a.source.localeCompare(b.source));

  const generatorPlugins = [...owners.entries()]
    .map(([pluginId, trackCount]) => {
      const p = inputs.panels.get(pluginId);
      return { pluginId, displayName: p?.displayName ?? pluginId, version: p?.version ?? 'unknown', sourceUrl: p?.sourceUrl ?? null, trackCount };
    })
    .sort((a, b) => a.displayName.localeCompare(b.displayName));

  const thirdPartyInstruments = finished.filter((d) => d.kind === 'instrument');
  const thirdPartyEffects = finished.filter((d) => d.kind === 'fx');
  return {
    thirdPartyInstruments,
    thirdPartyEffects,
    generatorPlugins,
    sampleCount,
    missingCount: finished.filter((d) => d.availability !== 'installed' && d.availability !== 'unknown').length,
    audio: { blobs: blobList, clipCount, samplerZoneCount, externalCount: blobList.filter((b) => b.mode === 'external').length },
    projectSamples: { count: items.length, unused: items.filter((i) => !i.inUse).length, items },
    embeddedStates,
    scanAvailable: scan !== null,
  };
}
