/**
 * Scene-selection logic for the import picker — pure, SDK-independent, testable.
 *
 * The exporter writes one or more bundles into this extension's storage dir, each
 * a `scene.json` (AbletonExportManifest) whose `scenes[]` array holds one or more
 * scenes. The picker lists every scene across every bundle and lets the user check
 * any subset; this module turns that subset into a single synthetic manifest the
 * existing `planMaterialization` can consume.
 *
 * Audio/MIDI paths are pre-resolved to ABSOLUTE here because a selection can span
 * bundles, and `planMaterialization` takes only ONE path resolver — so the only way
 * "scenes from different bundles" can work is to bake each scene's bundle dir into
 * its track paths up front. `planMaterialization` passes absolute paths through
 * untouched, so the downstream resolver becomes the identity `(p) => p`.
 *
 * Keeping this out of the SDK executor (extension.ts) mirrors `plan.ts`'s
 * philosophy: the easy-to-get-wrong mapping logic stays unit-testable without Live.
 */

import * as path from 'node:path';

import type { AbletonExportManifest, AbletonSceneEntry } from './bundle-types';
import { SUPPORTED_SCHEMA_VERSION } from './bundle-types';

/** One discovered, parsed export bundle. */
export interface BundleEntry {
  /** Absolute directory holding this bundle's scene.json + audio/ + midi/. */
  bundleDir: string;
  manifest: AbletonExportManifest;
}

/** A pointer into the catalog: which scene of which bundle. */
export interface SceneRef {
  bundleIndex: number;
  sceneIndex: number;
}

/**
 * Collapse a cross-bundle scene selection into one manifest with ABSOLUTE
 * audio/midi paths, ready for `planMaterialization(manifest, (p) => p)`.
 *
 * Scenes follow `selection` order. Descriptive fields come from the first
 * selected scene's bundle; the Live Set tempo is the first selected scene's
 * `tempoBpm` (BPM is per-scene in S&S today — mixing tempos across scenes is a
 * known rough edge, so the first scene wins).
 */
export function buildSelectedManifest(
  catalog: BundleEntry[],
  selection: SceneRef[],
): AbletonExportManifest {
  if (selection.length === 0) {
    throw new Error('buildSelectedManifest: empty selection');
  }

  const scenes: AbletonSceneEntry[] = selection.map(({ bundleIndex, sceneIndex }) => {
    const entry = catalog[bundleIndex];
    const scene = entry?.manifest.scenes[sceneIndex];
    if (!scene) {
      throw new Error(`buildSelectedManifest: no scene at ${bundleIndex}:${sceneIndex}`);
    }
    // path.resolve(bundleDir, rel) joins relative paths and passes absolute ones
    // through, matching the exporter's relative layout (e.g. "01-verse/audio/X.wav").
    const tracks = scene.tracks.map((t) => ({
      ...t,
      audio: t.audio ? path.resolve(entry.bundleDir, t.audio) : undefined,
      midi: t.midi ? path.resolve(entry.bundleDir, t.midi) : undefined,
    }));
    return { ...scene, tracks };
  });

  const firstEntry = catalog[selection[0].bundleIndex];
  const projectNames = Array.from(
    new Set(selection.map((s) => catalog[s.bundleIndex].manifest.project)),
  );

  return {
    schemaVersion: SUPPORTED_SCHEMA_VERSION,
    generator: firstEntry.manifest.generator,
    exportedAt: firstEntry.manifest.exportedAt,
    project: projectNames.join(' + '),
    // Ableton has ONE Set tempo. Use the project-GLOBAL tempo of the first
    // selected scene's bundle (S&S global overrides per-scene), NOT the scene's
    // own tempoBpm — otherwise importing e.g. a 164-BPM project would set Live to
    // whatever the first scene's stored value happened to be.
    tempoBpm: firstEntry.manifest.tempoBpm,
    scenes,
  };
}

/**
 * Parse the JSON string the picker modal returns — an array of
 * `"bundleIndex:sceneIndex"` tokens (empty array = cancelled). Malformed,
 * out-of-range, or duplicate tokens are dropped so a stale dialog can never point
 * at a scene that no longer exists.
 */
export function parsePickerResult(raw: string, catalog: BundleEntry[]): SceneRef[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const refs: SceneRef[] = [];
  const seen = new Set<string>();
  for (const token of parsed) {
    if (typeof token !== 'string') continue;
    const [b, s] = token.split(':');
    const bundleIndex = Number(b);
    const sceneIndex = Number(s);
    if (!Number.isInteger(bundleIndex) || !Number.isInteger(sceneIndex)) continue;
    if (!catalog[bundleIndex]?.manifest.scenes[sceneIndex]) continue;
    const key = `${bundleIndex}:${sceneIndex}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ bundleIndex, sceneIndex });
  }
  return refs;
}

/**
 * Build the picker modal's HTML body (served as a `data:text/html` URL via the
 * SDK's `showModalDialog`). Pre-checks the first (newest) bundle's scenes so a
 * fresh export still imports with a single click. The Import button collects the
 * checked `value="b:s"` tokens, JSON-stringifies them, and returns via the same
 * `close_and_send` postMessage the OK dialog uses; Cancel returns `[]`.
 */
export function renderPickerHtml(catalog: BundleEntry[]): string {
  const groups = catalog
    .map((entry, bundleIndex) => {
      const rows = entry.manifest.scenes
        .map((scene, sceneIndex) => {
          const checked = bundleIndex === 0 ? ' checked' : '';
          const label = escapeHtml(scene.name || `Scene ${sceneIndex + 1}`);
          return `<label class="scene"><input type="checkbox" value="${bundleIndex}:${sceneIndex}"${checked}> ${label}</label>`;
        })
        .join('');
      const title = escapeHtml(entry.manifest.project || 'Untitled');
      return `<div class="bundle"><div class="proj">${title}</div>${rows}</div>`;
    })
    .join('');

  return `<!doctype html><html><body style="font:13px -apple-system,system-ui,sans-serif;margin:0;padding:16px;color:#eee;background:#222">
<div style="margin-bottom:10px;font-weight:600">Choose scenes to import:</div>
<div style="max-height:300px;overflow:auto;border:1px solid #444;border-radius:4px;padding:8px">${groups}</div>
<div style="margin-top:16px;text-align:right">
<button onclick="cancel()" style="padding:6px 14px;margin-right:8px">Cancel</button>
<button onclick="importSel()" style="padding:6px 14px">Import</button>
</div>
<style>.bundle{margin-bottom:10px}.proj{color:#9ad;font-weight:600;margin-bottom:4px}.scene{display:block;padding:3px 0}</style>
<script>
function send(v){var p={method:'close_and_send',params:[v]};
(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.live||window.chrome&&window.chrome.webview).postMessage(p);}
function cancel(){send('[]');}
function importSel(){var xs=[].slice.call(document.querySelectorAll('input[type=checkbox]:checked')).map(function(c){return c.value;});send(JSON.stringify(xs));}
</script>
</body></html>`;
}

/** Escape text for inline HTML. Shared with extension.ts's message dialog. */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => {
    switch (c) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      default:
        return '&quot;';
    }
  });
}
