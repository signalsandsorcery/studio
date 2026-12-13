/**
 * S-871 P4b (D-499 headless): `project_dependencies` on a project of the engine core.
 *
 * The inventory is built from the open DOCUMENT (services/core-project-dependencies.ts names the real fields), never
 * the music DB. The machine's side is joined the way the legacy tool joins it: the plugin scan (installed /
 * blacklisted / incompatible), read with a bound so a running first scan never holds the tool (past it every plugin's
 * availability is `unknown`, said in the reply); the project's imported samples (`sas-app/projectSamples`); the saved
 * manifest's `audio` table (which blobs are `external`, read-only); and the panels this app has registered.
 *
 * (`project_verify_backup` needs no core handler: it reads only the file it is given and is classified `machine`.)
 */

import * as fs from 'fs';
import * as path from 'path';
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { getCurrentCoreProject } from '../../services/core-project-state';
import { mkRemediation } from '../../services/next-steps-engine';
import type { CoreDocument, CoreTrack } from '../../services/core-document';
import type { CoreDependencyInputs, ScanHit } from '../../services/core-project-dependencies';
import type { CoreProjectSample } from '../../services/core-project-samples';

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;

/** How long the tool waits for the plugin scan (core-plugin-hosting.ts `SCAN_READ_BOUND_MS`'s value). */
export const DEPENDENCY_SCAN_BOUND_MS = 2_000;
let scanBound = DEPENDENCY_SCAN_BOUND_MS;

/** Test seam: the scan bound (null: the default). */
export function _setDependencyScanBoundForTests(ms: number | null): void {
  scanBound = ms ?? DEPENDENCY_SCAN_BOUND_MS;
}

const TIMED_OUT = Symbol('timed out');

async function bounded<T>(work: () => Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const bound = new Promise<typeof TIMED_OUT>((r) => {
    timer = setTimeout(() => r(TIMED_OUT), ms);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([work(), bound]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Every distinct External identifier of the document, and every pluginId the app recorded for a slot. */
function slotIds(doc: CoreDocument, recordIds: (track: CoreTrack) => string[]): string[] {
  const ids = new Set<string>();
  for (const d of doc.project.decks) {
    for (const s of d.scenes) {
      for (const t of s.tracks) {
        for (const slot of t.chain) if (slot.type === 'external' && typeof slot.fields.identifier === 'string') ids.add(slot.fields.identifier);
        for (const id of recordIds(t)) ids.add(id);
      }
      for (const b of s.buses) for (const slot of b.chain) if (slot.type === 'external' && typeof slot.fields.identifier === 'string') ids.add(slot.fields.identifier);
    }
  }
  ids.delete('');
  return [...ids];
}

async function readScan(ids: readonly string[]): Promise<CoreDependencyInputs['scan']> {
  const { pluginScanCache } = await import('../../services/plugin-scan-cache');
  const r = await bounded(async () => {
    const [instruments, fx, blacklisted, unsupported] = await Promise.all([
      pluginScanCache.getAvailableInstruments(),
      pluginScanCache.getAvailableFx(),
      pluginScanCache.getBlacklistedFiles(),
      pluginScanCache.getUnsupportedPlugins(),
    ]);
    const byId = new Map<string, ScanHit>();
    for (const d of instruments) byId.set(d.pluginId.toLowerCase(), { pluginId: d.pluginId, name: d.name, instrument: true, ...(d.version ? { version: d.version } : {}) });
    for (const d of fx) if (!byId.has(d.pluginId.toLowerCase())) byId.set(d.pluginId.toLowerCase(), { pluginId: d.pluginId, name: d.name, instrument: false, ...(d.version ? { version: d.version } : {}) });
    const hits = new Map<string, ScanHit | undefined>();
    for (const id of ids) {
      const listed = byId.get(id.toLowerCase());
      if (listed) {
        hits.set(id, listed);
        continue;
      }
      // A slot's identifier is the core's class id (ADR 0006 D15): the core's scan names it per entry.
      const c = await pluginScanCache.getByClassId(id);
      hits.set(id, c ? { pluginId: c.descriptor.pluginId, name: c.descriptor.name, instrument: c.instrument, ...(c.descriptor.version ? { version: c.descriptor.version } : {}) } : undefined);
    }
    const blacklistedBasenames = new Set(
      blacklisted.map((f: string) => {
        const base = f.replace(/\\/gu, '/').split('/').pop() ?? f;
        return base.replace(/\.[^.]+$/u, '').toLowerCase();
      })
    );
    const incompatibleByName = new Map<string, string>();
    for (const u of unsupported) incompatibleByName.set(u.name.toLowerCase(), u.reason);
    return { hits, blacklistedBasenames, incompatibleByName };
  }, scanBound).catch((): typeof TIMED_OUT => TIMED_OUT);
  return r === TIMED_OUT ? null : r;
}

/** The saved manifest's `audio` table (read-only, one small file, a symlink never followed), or null. */
function readManifestAudio(packagePath: string | undefined): Map<string, 'embedded' | 'external'> | null {
  if (!packagePath) return null;
  try {
    const fd = fs.openSync(path.join(packagePath, 'manifest.json'), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    let text: string;
    try {
      text = fs.readFileSync(fd, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    const m = JSON.parse(text) as unknown;
    const audio = typeof m === 'object' && m !== null ? (m as { audio?: unknown }).audio : undefined;
    if (typeof audio !== 'object' || audio === null) return null;
    const out = new Map<string, 'embedded' | 'external'>();
    for (const [sha, a] of Object.entries(audio as Record<string, unknown>)) {
      const mode = typeof a === 'object' && a !== null ? (a as { mode?: unknown }).mode : undefined;
      if (mode === 'embedded' || mode === 'external') out.set(sha, mode);
    }
    return out;
  } catch {
    return null;
  }
}

async function readProjectSamples(): Promise<CoreProjectSample[]> {
  try {
    const { readCoreProjectSamples, projectSamplesToolCall } = await import('../../services/core-project-samples');
    return await readCoreProjectSamples(projectSamplesToolCall());
  } catch {
    return [];
  }
}

async function readPanels(): Promise<CoreDependencyInputs['panels']> {
  const out = new Map<string, { displayName: string; version: string; sourceUrl: string | null }>();
  try {
    const { PluginRegistry } = await import('../../services/plugin-registry');
    for (const reg of PluginRegistry.getInstance().getAllPlugins()) {
      const m = reg.manifest;
      out.set(m.id, { displayName: m.displayName, version: m.version, sourceUrl: m.repository ?? null });
    }
  } catch {
    /* no registry (headless tests): the panel ids stand for their names */
  }
  return out;
}

const project_dependencies: Handler = async () => {
  const action = 'project_dependencies';
  const a = activeCoreDocument();
  if (!a) {
    const reason = 'The project document is not loaded yet.';
    return { success: false, action, message: reason, error: 'project_not_loaded', remediation: mkRemediation('no_project_bound', { reason, fix: 'Wait for the project to finish opening, then retry.', retryable: true }) };
  }
  const doc = a.doc;
  const { buildCoreDependencyInventory } = await import('../../services/core-project-dependencies');
  const { corePluginRecords } = await import('../../services/core-plugin-hosting');
  const ids = slotIds(doc, (t) => [...corePluginRecords(t).values()].map((r) => r.pluginId));
  const [scan, projectSamples, panels] = await Promise.all([readScan(ids), readProjectSamples(), readPanels()]);
  const manifestAudio = readManifestAudio(getCurrentCoreProject()?.path);
  const inv = buildCoreDependencyInventory(doc, { scan, projectSamples, manifestAudio, panels });

  const unavailable = [...inv.thirdPartyInstruments, ...inv.thirdPartyEffects].filter((d) => d.availability !== 'installed' && d.availability !== 'unknown');
  const parts = [`${inv.thirdPartyInstruments.length} third-party synth(s)`, `${inv.thirdPartyEffects.length} third-party effect(s)`];
  if (unavailable.length > 0) parts.push(`${unavailable.length} NOT available here`);
  const blacklisted = unavailable.filter((d) => d.availability === 'blacklisted').length;
  const incompatible = unavailable.filter((d) => d.availability === 'incompatible').length;
  if (blacklisted > 0) parts.push(`${blacklisted} blacklisted (rescan to retry)`);
  if (incompatible > 0) parts.push(`${incompatible} incompatible (wrong CPU architecture — install the native build)`);
  parts.push(`${inv.generatorPlugins.length} S&S plugin(s)`);
  parts.push(`${inv.sampleCount} sample track(s)`);
  parts.push(`${inv.audio.blobs.length} audio file(s)${inv.audio.externalCount > 0 ? `, ${inv.audio.externalCount} stored outside the project` : ''}`);
  parts.push(`${inv.projectSamples.count} imported sample(s)`);
  if (inv.embeddedStates > 0) parts.push(`${inv.embeddedStates} saved plugin state(s)`);
  const why = (d: (typeof unavailable)[number]): string =>
    d.availability === 'blacklisted'
      ? `${d.name} (blacklisted — rescan plugins to retry)`
      : d.availability === 'incompatible'
        ? `${d.name} (installed but ${scan?.incompatibleByName.get(d.name.toLowerCase()) ?? 'wrong CPU architecture'})`
        : d.name;
  const message =
    `Dependencies: ${parts.join(' · ')}.` +
    (unavailable.length > 0 ? ` Unavailable here: ${unavailable.map(why).join(', ')}.` : '') +
    (inv.scanAvailable ? '' : ' The plugin scan could not be read in time, so whether each plugin is installed here is unknown (availability "unknown"); retry once the scan finishes.');
  return { success: true, action, message, changes: { ...inv } };
};

export const CORE_PROJECT_INTEGRITY_TOOL_HANDLERS: Readonly<Record<string, Handler>> = { project_dependencies };
