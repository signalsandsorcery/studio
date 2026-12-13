/**
 * sas-ableton-extension — "Import S&S scene"
 *
 * One-shot Ableton Live extension (Extensions SDK 1.0.0) that reads a Signals &
 * Sorcery export bundle (scene.json + audio/*.wav + midi/*.mid — see
 * ../sas-app/docs/ableton-export.md) and materializes it as Session-view
 * scene(s): per layer, an audio clip with the rendered S&S sound and/or a
 * device-less MIDI clip with the raw notes.
 *
 * Reconciled against @ableton-extensions/sdk 1.0.0 (sdk/.../dist/index.d.mts):
 *  - Session clips: ClipSlot.createAudioClip({filePath}) / createMidiClip(len)+notes
 *  - Song.tempo, Song.createScene/createAudioTrack/createMidiTrack
 *  - Resources.importIntoProject, Ui.registerContextMenuAction / withinProgressDialog
 *
 * The SDK has no native folder picker, so S&S and this extension share a known
 * handoff folder ({@link EXPORT_ROOT}); we import the most-recent bundle there.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import {
  initialize,
  type ActivationContext,
  type AudioTrack,
  type ExtensionContext,
  type NoteDescription,
  type Track,
} from "@ableton-extensions/sdk";

import { planMaterialization } from "./plan";
import { planArrangementImport } from "./plan-arrangement";
import {
  SUPPORTED_ARRANGEMENT_SCHEMA_VERSION,
  SUPPORTED_SCHEMA_VERSION,
} from "./bundle-types";
import type {
  AbletonExportManifest,
  AbletonMix,
  AbletonNote,
  ArrangementManifest,
} from "./bundle-types";
import {
  buildSelectedManifest,
  parsePickerResult,
  renderPickerHtml,
  escapeHtml,
  type BundleEntry,
  type SceneRef,
} from "./select";

const API_VERSION = "1.0.0";
const COMMAND_ID = "sas.importScene";
const ARRANGEMENT_COMMAND_ID = "sas.importArrangement";

// Handoff: extensions run under a restricted filesystem permission model and may
// only read their own storage/temp dirs (NOT ~/Music, Documents, etc.). So S&S
// writes bundles into this extension's storage directory, and we read from there.
// Audio files referenced by absolute path are still imported via the host-side
// Resources.importIntoProject, which is allowed to reach outside the sandbox.

type Ctx = ExtensionContext<typeof API_VERSION>;

/** Extension entry point — Live calls this on activation. */
export function activate(activation: ActivationContext): void {
  const context = initialize(activation, API_VERSION);
  context.commands.registerCommand(COMMAND_ID, () => {
    void runImport(context);
  });
  context.commands.registerCommand(ARRANGEMENT_COMMAND_ID, () => {
    void runArrangementImport(context);
  });
  // Shown when right-clicking a Session-view scene. (The SDK has no global menu
  // scope; "Scene" is the natural home for a scene import.)
  void context.ui.registerContextMenuAction("Scene", "Import S&S scene…", COMMAND_ID);
  void context.ui.registerContextMenuAction("Scene", "Import S&S mix…", ARRANGEMENT_COMMAND_ID);
}

interface ImportSummary {
  project: string;
  sceneCount: number;
  trackCount: number;
  clipCount: number;
}

async function runImport(context: Ctx): Promise<void> {
  try {
    const roots = [context.environment.storageDirectory, context.environment.tempDirectory].filter(
      (r): r is string => typeof r === "string" && r.length > 0,
    );
    const catalog = readCatalog(findAllBundles(roots));
    if (catalog.length === 0) {
      await showMessage(
        context,
        `No S&S bundle found.\n\nExport a scene from Signals & Sorcery Studio first (it writes into this extension's storage), then run this again.\n\nLooked in:\n${roots.join("\n") || "(no storage directory available)"}`,
      );
      return;
    }

    // A lone scene needs no decision; otherwise let the user check any scenes
    // across any bundles. Cancel / nothing-checked returns an empty selection.
    const totalScenes = catalog.reduce((n, e) => n + e.manifest.scenes.length, 0);
    let selection: SceneRef[];
    if (totalScenes === 1) {
      selection = [{ bundleIndex: 0, sceneIndex: 0 }];
    } else {
      const raw = await context.ui
        .showModalDialog(`data:text/html,${encodeURIComponent(renderPickerHtml(catalog))}`, 460, 480)
        .catch(() => "[]");
      selection = parsePickerResult(raw, catalog);
    }
    if (selection.length === 0) return; // cancelled / nothing chosen

    const manifest = buildSelectedManifest(catalog, selection);
    const summary = (await context.ui.withinProgressDialog(
      `Importing ${selection.length} scene(s)…`,
      { progress: 0 },
      (update) => materialize(context, manifest, update),
    )) as ImportSummary;

    await showMessage(
      context,
      `Imported "${summary.project}": ${summary.sceneCount} scene(s), ${summary.trackCount} track(s), ${summary.clipCount} clip(s).`,
    );
  } catch (err) {
    await showMessage(context, `Import failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Plan a pre-built manifest → create scenes/tracks/clips in the current Live Set. */
async function materialize(
  context: Ctx,
  manifest: AbletonExportManifest,
  update: (text: string, progress?: number) => Promise<void>,
): Promise<ImportSummary> {
  // Track paths in `manifest` are already absolute (see buildSelectedManifest),
  // so the planner's path resolver is the identity.
  const plan = planMaterialization(manifest, (p) => p);

  const song = context.application.song;
  song.tempo = plan.tempoBpm;

  // Append a fresh block of scene rows for THIS import — never rename or reuse
  // the user's existing scenes. Row i of the import lives at sceneBase + i, so
  // re-importing simply adds another clearly-separate block (non-destructive).
  const sceneBase = song.scenes.length;
  for (let i = 0; i < plan.scenes.length; i++) {
    await song.createScene(-1);
  }
  plan.scenes.forEach((name, i) => {
    song.scenes[sceneBase + i].name = name;
  });

  // Fresh tracks for this import block. New MIDI tracks have no instrument —
  // exactly the "raw MIDI" the bundle intends.
  const tracks: Track<typeof API_VERSION>[] = [];
  for (const t of plan.tracks) {
    const track = t.kind === "audio" ? await song.createAudioTrack() : await song.createMidiTrack();
    if (t.mix) await applyMix(track, t.mix);
    tracks.push(track);
  }

  // Clips → the rows we just appended.
  let done = 0;
  for (const clip of plan.clips) {
    const slot = tracks[clip.trackIndex]?.clipSlots[sceneBase + clip.sceneIndex];
    if (slot) {
      if (clip.kind === "audio" && clip.audioPath) {
        await slot.createAudioClip({ filePath: await importedPath(context, clip.audioPath) });
      } else if (clip.kind === "midi") {
        const midiClip = await slot.createMidiClip(clip.lengthBeats);
        midiClip.notes = (clip.notes ?? []).map(toNoteDescription);
      }
    }
    done += 1;
    await update(`Imported ${done}/${plan.clips.length} clips…`, Math.round((done / plan.clips.length) * 100));
  }

  return {
    project: manifest.project,
    sceneCount: plan.scenes.length,
    trackCount: plan.tracks.length,
    clipCount: plan.clips.length,
  };
}

/**
 * Import the newest S&S ARRANGEMENT bundle (arrangement.json — written by
 * "Export Mix to Ableton") into Live's Arrangement view: one audio track per
 * layer + a muted reference-master track, clips at exact beat positions with
 * source-region markers, and a locator per arrangement block.
 */
async function runArrangementImport(context: Ctx): Promise<void> {
  try {
    const roots = [context.environment.storageDirectory, context.environment.tempDirectory].filter(
      (r): r is string => typeof r === "string" && r.length > 0,
    );
    const bundles = findArrangementBundles(roots);
    const entry = bundles
      .map((dir) => readArrangementManifest(dir))
      .find((e): e is { bundleDir: string; manifest: ArrangementManifest } => e !== null);
    if (!entry) {
      await showMessage(
        context,
        `No S&S mix bundle found.\n\nIn Signals & Sorcery Studio: open the arrangement, press "Export…", tick "Ableton hand-off" and export — then run this again. (A cloud mix: the Arranger panel's "→ ABLETON".)\n\nLooked in:\n${roots.join("\n") || "(no storage directory available)"}`,
      );
      return;
    }

    const summary = (await context.ui.withinProgressDialog(
      `Importing mix "${entry.manifest.project}"…`,
      { progress: 0 },
      (update) => materializeArrangement(context, entry.manifest, entry.bundleDir, update),
    )) as { trackCount: number; clipCount: number; warnings: string[] };

    const warningText =
      summary.warnings.length > 0 ? `\n\nNotes:\n• ${summary.warnings.join("\n• ")}` : "";
    await showMessage(
      context,
      `Imported mix "${entry.manifest.project}" (#${entry.manifest.draftId.slice(0, 8)}): ` +
        `${summary.trackCount} track(s), ${summary.clipCount} clip(s).${warningText}`,
    );
  } catch (err) {
    await showMessage(context, `Mix import failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function materializeArrangement(
  context: Ctx,
  manifest: ArrangementManifest,
  bundleDir: string,
  update: (text: string, progress?: number) => Promise<void>,
): Promise<{ trackCount: number; clipCount: number; warnings: string[] }> {
  const plan = planArrangementImport(manifest, (rel) => path.join(bundleDir, rel));

  const song = context.application.song;
  // Tempo FIRST: unwarped clip beat→seconds conversion depends on it, and the
  // stems are rendered at exactly this tempo (warped clips play 1:1).
  song.tempo = plan.tempoBpm;

  const tracks: AudioTrack<typeof API_VERSION>[] = [];
  for (const t of plan.tracks) {
    const track = await song.createAudioTrack();
    try {
      track.name = t.name;
      track.mute = t.muted;
      if (t.volumeParam !== null) {
        const vol = track.mixer.volume;
        await vol.setValue(clampParam(vol, t.volumeParam));
      }
    } catch {
      /* naming/mixer/mute control is non-critical */
    }
    tracks.push(track);
  }

  // One importIntoProject per SOURCE FILE (an arrangement references each stem
  // from many clips — importing per clip would copy the WAV dozens of times).
  const imported = new Map<string, string>();
  const importedPathMemo = async (absPath: string): Promise<string> => {
    const hit = imported.get(absPath);
    if (hit) return hit;
    const resolved = await importedPath(context, absPath);
    imported.set(absPath, resolved);
    return resolved;
  };

  let done = 0;
  for (const clip of plan.clips) {
    const track = tracks[clip.trackIndex];
    if (track) {
      const filePath = await importedPathMemo(clip.audioPath);
      try {
        const created = await track.createAudioClip({ ...clip.args, filePath });
        try {
          created.name = clip.name;
        } catch {
          /* clip naming is cosmetic */
        }
      } catch {
        plan.warnings.push(`clip "${clip.name}" could not be created`);
      }
    }
    done += 1;
    await update(
      `Placed ${done}/${plan.clips.length} clips…`,
      Math.round((done / plan.clips.length) * 90),
    );
  }

  for (const cue of plan.cuePoints) {
    try {
      const point = await song.createCuePoint(cue.time);
      point.name = cue.name;
    } catch {
      /* locators are nice-to-have */
    }
  }
  await update("Done", 100);

  return { trackCount: plan.tracks.length, clipCount: plan.clips.length, warnings: plan.warnings };
}

/** Arrangement bundles (dirs containing arrangement.json), newest-first. */
function findArrangementBundles(roots: string[]): string[] {
  const candidates: string[] = [];
  for (const root of roots) {
    if (safeExists(path.join(root, "arrangement.json"))) candidates.push(root);
    let names: string[] = [];
    try {
      names = fs.readdirSync(root);
    } catch {
      names = [];
    }
    for (const name of names) {
      const p = path.join(root, name);
      try {
        if (fs.statSync(p).isDirectory() && safeExists(path.join(p, "arrangement.json"))) {
          candidates.push(p);
        }
      } catch {
        /* skip unreadable entries */
      }
    }
  }
  const seen = new Set<string>();
  const unique = candidates.filter((c) => (seen.has(c) ? false : (seen.add(c), true)));
  unique.sort(
    (a, b) => mtimeOf(path.join(b, "arrangement.json")) - mtimeOf(path.join(a, "arrangement.json")),
  );
  return unique;
}

function readArrangementManifest(
  bundleDir: string,
): { bundleDir: string; manifest: ArrangementManifest } | null {
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(bundleDir, "arrangement.json"), "utf8"),
    ) as ArrangementManifest;
    if (manifest.schemaVersion !== SUPPORTED_ARRANGEMENT_SCHEMA_VERSION) return null;
    if (manifest.kind !== "arrangement" || !Array.isArray(manifest.clips)) return null;
    return { bundleDir, manifest };
  } catch {
    return null;
  }
}

/**
 * Copy the WAV into the Live project (so Live manages it and the set doesn't
 * reference the bundle folder). Falls back to the original path if the import
 * fails (e.g. on an unsaved Set).
 */
async function importedPath(context: Ctx, absPath: string): Promise<string> {
  try {
    return await context.resources.importIntoProject(absPath);
  } catch {
    return absPath;
  }
}

function toNoteDescription(n: AbletonNote): NoteDescription {
  return { pitch: n.pitch, startTime: n.startBeat, duration: n.durationBeats, velocity: n.velocity };
}

/**
 * Apply S&S per-track mix to an Ableton track's mixer knobs. The rendered audio is
 * pan-neutral + RMS-normalized, so these knobs are how the S&S pan and (fader)
 * volume are reproduced — they don't double up with the audio. Best-effort: a
 * mixer failure must not abort the whole import. Values clamped to each param range.
 */
async function applyMix(track: Track<typeof API_VERSION>, mix: AbletonMix): Promise<void> {
  try {
    const vol = track.mixer.volume;
    await vol.setValue(clampParam(vol, mix.volume));
    const pan = track.mixer.panning;
    await pan.setValue(clampParam(pan, mix.pan));
  } catch {
    /* mixer control is non-critical; leave the knob at its default on failure */
  }
}

function clampParam(param: { min: number; max: number }, value: number): number {
  return Math.max(param.min, Math.min(param.max, value));
}

/**
 * All bundles across the given roots, newest-first by scene.json mtime. A bundle
 * is either a `scene.json` directly in a root, or a subfolder containing one.
 */
function findAllBundles(roots: string[]): string[] {
  const candidates: string[] = [];
  for (const root of roots) {
    if (safeExists(path.join(root, "scene.json"))) candidates.push(root);
    let names: string[] = [];
    try {
      names = fs.readdirSync(root);
    } catch {
      names = [];
    }
    for (const name of names) {
      const p = path.join(root, name);
      try {
        if (fs.statSync(p).isDirectory() && safeExists(path.join(p, "scene.json"))) candidates.push(p);
      } catch {
        /* skip unreadable entries */
      }
    }
  }
  const seen = new Set<string>();
  const unique = candidates.filter((c) => (seen.has(c) ? false : (seen.add(c), true)));
  unique.sort((a, b) => mtimeOf(path.join(b, "scene.json")) - mtimeOf(path.join(a, "scene.json")));
  return unique;
}

/** Read + parse each bundle's scene.json, skipping unparseable, empty, or unsupported-version ones. */
function readCatalog(bundleDirs: string[]): BundleEntry[] {
  const catalog: BundleEntry[] = [];
  for (const bundleDir of bundleDirs) {
    try {
      const manifest = JSON.parse(
        fs.readFileSync(path.join(bundleDir, "scene.json"), "utf8"),
      ) as AbletonExportManifest;
      if (manifest.schemaVersion !== SUPPORTED_SCHEMA_VERSION) continue;
      if (!Array.isArray(manifest.scenes) || manifest.scenes.length === 0) continue;
      catalog.push({ bundleDir, manifest });
    } catch {
      /* skip unreadable / invalid bundle */
    }
  }
  return catalog;
}

function safeExists(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function mtimeOf(p: string): number {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

/** Minimal closable info dialog via the SDK's webview modal. */
async function showMessage(context: Ctx, text: string): Promise<void> {
  const body = escapeHtml(text).replace(/\n/g, "<br>");
  const html = `<!doctype html><html><body style="font:13px -apple-system,system-ui,sans-serif;margin:0;padding:16px;color:#eee;background:#222">
<div>${body}</div>
<div style="margin-top:16px;text-align:right"><button onclick="ok()" style="padding:6px 14px">OK</button></div>
<script>function ok(){var p={method:'close_and_send',params:['ok']};
(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.live||window.chrome&&window.chrome.webview).postMessage(p);}</script>
</body></html>`;
  await context.ui.showModalDialog(`data:text/html,${encodeURIComponent(html)}`, 460, 200).catch(() => {});
}
