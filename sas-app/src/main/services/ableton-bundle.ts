/**
 * The Ableton bundle writer, with no project reads. Whatever produces the scenes (ableton-core-export.ts) hands it
 * plain inputs; this module writes the bundle the `sas-ableton-extension` imports: per-scene `audio/*.wav` and
 * `midi/*.mid`, and the `scene.json` manifest (`shared/types/ableton-export.types.ts`).
 *
 * It also owns the handoff location (the extension's sandboxed storage folder) and the render-lock glue, so every
 * surface (IPC, agent tools) runs the same flow. A bundle is built beside its place and moved there whole.
 */
import * as crypto from 'crypto';
import { constants } from 'fs';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import type {
  AbletonExportManifest,
  AbletonExportResult,
  AbletonLayer,
  AbletonMix,
  AbletonNote,
  AbletonSceneEntry,
  AbletonTrackEntry,
} from '../../shared/types/ableton-export.types';
import { encodeTrackToSMF, sanitizeFilename, type MidiClipInput } from '../utils/midi-file-writer';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';
import { isDiskFullText } from '../../shared/disk-space-message';
import { retryOnBusy } from '../../shared/retry-fs';
import { applySceneLevelToFile } from './scene-level-service';

/** One track of a scene, ready to write. */
export interface BundleTrackInput {
  name: string;
  layer: AbletonLayer;
  role: string | null;
  /** Absolute path of the WAV to copy into the bundle, or null if none. */
  audioSrc: string | null;
  /** What is still to be put on the copied WAV, in dB (its bus's and its scene's fader). */
  gainDb?: number;
  /** MIDI clips to encode (an SMF plus inline notes), or null when there are none. */
  midiClips: MidiClipInput[] | null;
  /** Mixer state for the manifest, or null to leave it out. */
  mix: AbletonMix | null;
}

/** One scene, ready to write. */
export interface BundleSceneInput {
  /** The scene's folder inside the bundle (`01-Verse`). */
  folder: string;
  name: string;
  bars: number;
  tempoBpm: number;
  /** The Set's meter pair, kept separate from the scene's own `timeSignature`. */
  timeSig: [number, number];
  /** The scene's own meter ("N/D"): the SMF's FF 58 and the manifest entry. */
  timeSignature: string;
  key: string | null;
  tracks: BundleTrackInput[];
}

/** The scene folder name: its 1-based position, two digits, then the sanitized name. */
export function sceneFolderName(position: number, sceneName: string): string {
  return `${String(position + 1).padStart(2, '0')}-${sanitizeFilename(sceneName)}`;
}

/**
 * Write one scene's files under `outputDir/<folder>` and answer its manifest entry (without a `bus` field: the caller
 * adds recipes). Collision-free base names cover both a track's WAV and MID; a track that produced neither is left out.
 * A failed audio copy is a warning, not a failure; a full disk is a failure, since nothing after it would fit either.
 */
export async function writeBundleScene(
  outputDir: string,
  scene: BundleSceneInput,
  warnings: string[]
): Promise<AbletonSceneEntry> {
  const bases = assignUniqueBases(scene.tracks.map((t) => t.name));
  const entries: AbletonTrackEntry[] = [];
  for (let i = 0; i < scene.tracks.length; i++) {
    const p = scene.tracks[i];
    const base = bases[i];
    const entry: AbletonTrackEntry = { name: p.name, layer: p.layer, role: p.role };
    if (p.mix) entry.mix = p.mix;

    if (p.audioSrc) {
      const rel = path.posix.join(scene.folder, 'audio', `${base}.wav`);
      const abs = path.join(outputDir, scene.folder, 'audio', `${base}.wav`);
      try {
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.copyFile(p.audioSrc, abs, constants.COPYFILE_FICLONE);
        await applySceneLevelToFile(abs, p.gainDb ?? 0);
        entry.audio = rel;
      } catch (err: unknown) {
        await fs.rm(abs, { force: true });
        if (isDiskFull(err)) throw err;
        warnings.push(`Scene "${scene.name}": failed to copy audio for "${p.name}": ${errMsg(err)}`);
      }
    }

    if (p.midiClips) {
      const rel = path.posix.join(scene.folder, 'midi', `${base}.mid`);
      const abs = path.join(outputDir, scene.folder, 'midi', `${base}.mid`);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      const bytes = encodeTrackToSMF({ trackName: p.name, clips: p.midiClips, bpm: scene.tempoBpm, timeSignature: scene.timeSignature });
      await fs.writeFile(abs, Buffer.from(bytes));
      entry.midi = rel;
      entry.notes = flattenNotes(p.midiClips);
    }

    if (entry.audio || entry.midi) entries.push(entry);
  }
  return {
    name: scene.name,
    bars: scene.bars,
    tempoBpm: scene.tempoBpm,
    timeSig: scene.timeSig,
    timeSignature: scene.timeSignature,
    key: scene.key,
    tracks: entries,
  };
}

/** The bundle manifest. The Session's one tempo is the project's, else the first scene's, else 120. */
export function makeManifest(
  project: { name: string; tempo: number },
  scenes: AbletonSceneEntry[],
  appVersion: string
): AbletonExportManifest {
  return {
    schemaVersion: 1,
    generator: `${APP_DISPLAY_NAME} ${appVersion}`,
    exportedAt: new Date().toISOString(),
    project: project.name,
    tempoBpm: project.tempo > 0 ? project.tempo : scenes[0]?.tempoBpm ?? 120,
    scenes,
  };
}

export async function writeManifest(outputDir: string, manifest: AbletonExportManifest): Promise<void> {
  await fs.writeFile(path.join(outputDir, 'scene.json'), JSON.stringify(manifest, null, 2), 'utf8');
}

/**
 * Build a bundle beside `outputDir` and move it there whole: Live never finds half a bundle, and an export that fails
 * leaves the one from before as it was. `fill` writes the files, its last act the manifest.
 */
export async function publishBundle<T>(outputDir: string, fill: (staging: string) => Promise<T>): Promise<T> {
  const parent = path.dirname(outputDir);
  const name = path.basename(outputDir);
  const mark = crypto.randomBytes(4).toString('hex');
  const staging = path.join(parent, `.${name}.staging-${mark}`);
  const before = path.join(parent, `.${name}.before-${mark}`);
  await fs.mkdir(staging, { recursive: true });
  try {
    const result = await fill(staging);
    const replaces = await fs.stat(outputDir).then(() => true, () => false);
    if (replaces) await retryOnBusy(() => fs.rename(outputDir, before));
    try {
      await retryOnBusy(() => fs.rename(staging, outputDir));
    } catch (err: unknown) {
      if (replaces) await fs.rename(before, outputDir);
      throw err;
    }
    await fs.rm(before, { recursive: true, force: true }).catch((): undefined => undefined);
    return result;
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch((): undefined => undefined);
  }
}

/** Sanitized, collision-free base names (no extension); `_2`, `_3`, … on a clash (case-insensitive). */
export function assignUniqueBases(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((raw) => {
    const base = sanitizeFilename(raw);
    let candidate = base;
    let n = 2;
    while (used.has(candidate.toLowerCase())) {
      candidate = `${base}_${n}`;
      n++;
    }
    used.add(candidate.toLowerCase());
    return candidate;
  });
}

/**
 * Flatten MIDI clips into clip-relative notes for the manifest: the earliest clip starts at beat 0 (Session clips
 * start at 0), and the offsets between clips of one track are kept.
 */
export function flattenNotes(clips: MidiClipInput[]): AbletonNote[] {
  if (clips.length === 0) return [];
  const minStart = Math.min(...clips.map((c) => c.startTime));
  const out: AbletonNote[] = [];
  for (const c of clips) {
    const clipOffset = c.startTime - minStart;
    for (const n of c.notes) {
      out.push({
        pitch: n.pitch,
        startBeat: Math.max(0, clipOffset + n.startBeat),
        durationBeats: n.durationBeats,
        velocity: n.velocity,
      });
    }
  }
  return out;
}

export function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A write that failed because the disk is full (the system's code, or its words in a render's answer). */
export function isDiskFull(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === 'ENOSPC' || /not enough (free )?disk space/i.test(errMsg(err)) || isDiskFullText(errMsg(err));
}

/** The app's version for a bundle's `generator` (the package's outside Electron). */
export async function bundleAppVersion(): Promise<string> {
  try {
    const { app } = await import('electron');
    if (app?.getVersion) return app.getVersion();
  } catch {
    /* not under Electron */
  }
  return process.env.npm_package_version ?? 'dev';
}

// ── The handoff location and the render-lock glue ──────────────────────────────────────────────────────────────────

/**
 * The sas-ableton-extension reads bundles from its sandboxed STORAGE directory
 * (`…/Ableton/Extensions Data/<author-slug>.<name>`); extensions may not read ~/Music etc. It must equal the
 * extension's `environment.storageDirectory`, which Live derives from its per-user app-data root on each OS:
 * macOS `~/Library/Application Support/Ableton`, Windows `%APPDATA%\Ableton`.
 */
export function getAbletonExtensionsDataRoot(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  // Join with the TARGET platform's separator so simulating one OS from the other yields the exact shape Live uses.
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'win32') {
    const appData = env.APPDATA || p.join(homeDir, 'AppData', 'Roaming');
    return p.join(appData, 'Ableton', 'Extensions Data');
  }
  return p.join(homeDir, 'Library', 'Application Support', 'Ableton', 'Extensions Data');
}

export const ABLETON_EXPORT_ROOT = path.join(getAbletonExtensionsDataRoot(), 'signals--sorcery.sas-ableton-extension');

/** A whole-project export of many renders can run minutes; the lock's 5-minute default is too short. */
export const EXPORT_LOCK_TIMEOUT_MS = 30 * 60 * 1000;

/** Bundle folder inside the extension's handoff dir (the root is created if needed). */
export async function abletonBundlePath(name: string): Promise<string> {
  try {
    await fs.mkdir(ABLETON_EXPORT_ROOT, { recursive: true });
  } catch {
    /* non-fatal: the export surfaces a write error later if this failed */
  }
  return path.join(ABLETON_EXPORT_ROOT, sanitizeFilename(`${name} (Ableton)`));
}

/**
 * Run an export under the render lock (stop-the-world), with the lock's `reportProgress` as the progress sink (the
 * UI's `transition:render-lock-event`, kind 'ableton-export'). A concurrent render answers in words, not a throw.
 * Without a configured lock (a headless start) the export runs without it, as every other export does.
 */
export async function runUnderAbletonExportLock(
  run: (onProgress: (stage: string, detail?: string) => void) => Promise<AbletonExportResult>,
): Promise<AbletonExportResult> {
  const { getTransitionRenderLock, ConcurrentTransitionRenderError } = await import('./transition-render-lock');
  let lock: ReturnType<typeof getTransitionRenderLock>;
  try {
    lock = getTransitionRenderLock();
  } catch {
    return run(() => undefined);
  }
  try {
    return await lock.withLock(
      async (ctx) => run((stage, detail) => ctx.reportProgress(stage, detail)),
      { kind: 'ableton-export', timeoutMs: EXPORT_LOCK_TIMEOUT_MS },
    );
  } catch (err: unknown) {
    if (err instanceof ConcurrentTransitionRenderError) {
      return { success: false, warnings: [], error: 'Another render is running. Try again when it is done.' };
    }
    throw err;
  }
}
